import { splitMobilePayment } from '../helpers/paymentMessages.js'
import { addKeyword, EVENTS } from '@builderbot/bot'
import { run, runUpdatePromptServicesProduct } from '../services/openai/index.js'
import {
    getWhatsapp,
    putWhatsapp,
    whatsappStatus,
    regexAlarm,
    putWhatsappEmailVendor,
    putWhatsappOrderConfirmation,
    getWhatsappWhitelist,
    promptUpdateProductWhatsapp,
    promptGetWhatsapp,
    getWhatsappConversation,
    postWhatsappConversation
} from '../services/aws/index.js'

import { defaultLogger } from '../helpers/cloudWatchLogger.js'
import { getProfilePictureInfo } from '../helpers/whatsappProfile.js'
import {
    markMessageReady,
    waitForTurn,
    isStillMyTurn,
    clearConversationAfterResponse,
    buildCombinedInput,
    getConversationState,
    getCurrentVersion,
    waitForMyMessageEntryInBuffer,
    isRafagaVivaActive,
    isGreetingResetTrigger,
    resolveSilenceTextAudioWaitMs
} from '../helpers/conversationBuffer.js'

// Constantes de configuración
let TIMEOUT_MS = 5000 // Debounce legacy (se recalcula por turno desde SILENCE_TEXT_AUDIO_SECONDS)

// Almacenamiento en memoria para gestionar mensajes de usuarios
const userBuffers = {} // Buffer de mensajes por usuario
const userTimeouts = {} // Timeouts por usuario

/**
 * Función auxiliar para pausar la ejecución
 * @param {number} ms - Milisegundos a esperar
 * @returns {Promise} Promesa que se resuelve después del tiempo especificado
 */
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// ============================================================
// KEEP-ALIVE DE PRESENCIA ("escribiendo…")
// ============================================================
// WhatsApp Baileys borra el estado "composing" tras ~15s de inactividad.
// Mantenerlo refrescándolo cada PRESENCE_REFRESH_MS hasta que se llame a stop().
// - presenceType: 'composing' (texto/imagen) o 'recording' (audio)
// - Devuelve { stop(): Promise<void> } para finalizar
// ============================================================
const PRESENCE_REFRESH_MS = 10 * 1000 // 10s
const startPresenceKeepAlive = (provider, jid, { presenceType = 'composing', file = 'chatbot.js' } = {}) => {
    let stopped = false
    let refreshTimer = null

    const fireAndForgetSend = () => {
        if (stopped || !provider || !provider?.vendor?.sendPresenceUpdate || !jid) return
        ;(async () => {
            try {
                await provider.vendor.sendPresenceUpdate(presenceType, jid)
                defaultLogger.debug('Presence keep-alive reenviado', {
                    jid, presenceType,
                    action: 'presence_keepalive_refresh',
                    file
                })
            } catch (e) {
                defaultLogger.debug('Presence keep-alive error silencioso (no fatal)', {
                    jid, presenceType,
                    error: e?.message || String(e),
                    action: 'presence_keepalive_error_swallowed',
                    file
                })
            }
        })()
    }

    fireAndForgetSend()
    refreshTimer = setInterval(fireAndForgetSend, PRESENCE_REFRESH_MS)

    const stop = async () => {
        if (stopped) return
        stopped = true
        if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null }
        try {
            if (provider?.vendor?.sendPresenceUpdate && jid) {
                await provider.vendor.sendPresenceUpdate('paused', jid)
                defaultLogger.debug('Presence keep-alive detenido → paused', {
                    jid, presenceType,
                    action: 'presence_keepalive_stopped',
                    file
                })
            }
        } catch (_) { /* no-op */ }
    }
    return { stop }
}


function extractNumber(ctx) {
    try {
        const from = ctx.from
        const remoteJid = ctx?.key?.remoteJid ? ctx.key.remoteJid.split('@')[0] : ''
        const remoteJidAlt = ctx?.key?.remoteJidAlt ? ctx.key.remoteJidAlt.split('@')[0] : ''

        if (from && from.length <= 11) return from
        if (remoteJidAlt && remoteJidAlt.length <= 11) return remoteJidAlt
        if (remoteJid && remoteJid.length <= 11) return remoteJid
        return from
    } catch (error) {
        defaultLogger.error('Error extrayendo número', {
            error: error.message,
            stack: error.stack,
            context: ctx,
            action: 'extract_number_error',
            file: 'chatbot.js'
        })
        return ctx.from
    }
}

/**
 * Flujo principal del chatbot que maneja la conversación por defecto
 * cuando no hay coincidencias con palabras clave
 */
export const chatbot = addKeyword(EVENTS.WELCOME)
    // ÚNICO addAction: TODO (validaciones, coordinación, espera, IA, enviar) en un solo bloque.
    // Esto evita que BuilderBot encole 2 acciones por usuario separadas (la primera tardando 10s
    // en whitelist/DB y el audio NI ENTRA hasta que termina todo el flujo).
    .addAction(async (ctx, { state, endFlow, flowDynamic, provider }) => {
        try {
            const userId = ctx.key.remoteJid
            const numberPhone = extractNumber(ctx)
            const name = ctx?.pushName ?? ''
            const { profilePictureJid, profilePictureUrl } = await getProfilePictureInfo(ctx, provider, {
                userId,
                numberPhone,
                name,
                file: 'chatbot.js'
            })

            defaultLogger.info('Ctx received', {
                    userId,
                    numberPhone,
                    name,
                    profilePictureJid,
                    profilePictureUrl,
                    messageBody: 'ctx',
                    ctx: ctx,
                    action: 'ctx_received',
                    file: 'chatbot.js'
            })

            if(hasOnlyEmoji(ctx.body)){
                defaultLogger.info('No responder usuario envio solo Emoji', {
                    userId,
                    numberPhone,
                    name,
                    action: 'hasOnlyEmoji',
                    file: 'chatbot.js'
                })
                return endFlow()
            }

            defaultLogger.info('Iniciando procesamiento de mensaje (texto - unico addAction)', {
                userId,
                numberPhone,
                name,
                messageBody: ctx.body,
                action: 'message_received',
                timestamp: new Date().toISOString(),
                file: 'chatbot.js'
            })

            // ================ COORDINACIÓN COMPARTIDA ================
            // ✅ NUEVA LÓGICA: esperar a que ESTE mensaje esté en el buffer
            // (por race condition, nuestro listener Baileys addReceivedFromRawMessage
            //  puede correrse DESPUÉS de BuilderBot addAction).
            // Cuando encontramos nuestra propia entry en conv.messages → tomamos
            // entry.version como flowVersion. Así SIN DESFASE sin importar orden.
            let {
                version: myVersion,
                entryId: myConversationEntryId,
                matchedBy: myMatchType
            } = await waitForMyMessageEntryInBuffer(numberPhone, {
                type: 'text',
                messageId: ctx?.key?.id || null,
                contentCandidate: String(ctx.body || ''),
                file: 'chatbot.js'
            })
            // ============================================================
            // GUARD: si waitForMyMessageEntryInBuffer hizo timeout (fallback
            // a version global porque el listener Baileys NUNCA insertó
            // el mensaje en buffer), DESCARTAMOS camino coordinado.
            // Forzamos myVersion=0 para que entre al legacy fallback de
            // 5s y responda sin coordinación (no se queda esperando 8s
            // extra del watchdog buffer_empty).
            // ============================================================
            if (myMatchType === 'timeout_fallback_global_version' && Number(myVersion || 0) <= 0) {
                defaultLogger.warn('WaitForMyEntry timeout → camino LEGACY (texto sin coordinación). Listener Baileys no insertó mensaje en buffer', {
                    userId, numberPhone, name,
                    myMatchType,
                    fallbackVersion: Number(myVersion || 0),
                    legacyTimeoutMs: TIMEOUT_MS,
                    action: 'conversation_flow_skip_coordinated_timeout_myentry',
                    file: 'chatbot.js'
                })
                myVersion = 0
                if (myConversationEntryId) myConversationEntryId = null
            }
            // ============================================================
            // GUARD "RESPUESTA FANTASMA": BuilderBot puede despachar este
            // flujo TARDE (cola por usuario). Si el mensaje YA fue
            // respondido en un turno anterior, su entry ya no está en el
            // buffer → NO caer a legacy (respondería el mismo texto otra vez).
            // ============================================================
            if (myMatchType === 'already_answered') {
                defaultLogger.info('Texto: mensaje YA respondido previamente → flujo termina en silencio (evita respuesta fantasma)', {
                    userId, numberPhone, name,
                    messageId: ctx?.key?.id || null,
                    messageBody: ctx.body,
                    action: 'conversation_text_already_answered_skip',
                    file: 'chatbot.js'
                })
                userBuffers[userId] = []
                if (userTimeouts[userId]) { clearTimeout(userTimeouts[userId]); userTimeouts[userId] = null }
                return endFlow()
            }
            const convStateBefore = getConversationState(numberPhone)
            defaultLogger.info('Conversación compartida (texto - snapshot después de encontrar mi entry)', {
                userId,
                numberPhone,
                name,
                phoneKey: convStateBefore.phoneKey,
                myVersion,
                myConversationEntryId,
                myMatchType,
                currentVersion: convStateBefore.version,
                bufferCount: convStateBefore.bufferCount,
                meaningfulCount: convStateBefore.meaningfulCount,
                bufferTypes: convStateBefore.bufferTypes,
                lastActivityAt: convStateBefore.lastActivityAt ? new Date(convStateBefore.lastActivityAt).toISOString() : null,
                action: 'conversation_flow_init_text',
                file: 'chatbot.js'
            })
            const curr = state.getMyState() || {}
            await state.update({
                ...curr,
                conversationVersion: myVersion,
                conversationEntryId: myConversationEntryId || curr?.conversationEntryId || null,
                conversationPhoneKey: convStateBefore.phoneKey
            })
            // =========================================================

            // Inicializar buffer de mensajes si no existe (legacy fallback)
            if (!userBuffers[userId]) userBuffers[userId] = []
            // Evitar duplicados legacy
            if (userBuffers[userId].indexOf(ctx.body) !== -1) {
                defaultLogger.info('Mensaje duplicado (legacy buffer), ignorando...', {
                    userId, numberPhone, name,
                    action: 'duplicate_message',
                    file: 'chatbot.js'
                })
                return endFlow()
            }
            userBuffers[userId].push(ctx.body)

            // Reiniciar timeout legacy
            if (userTimeouts[userId]) clearTimeout(userTimeouts[userId])

            // ============ VALIDACIONES (SOLO UNA VEZ - ya no son duplicadas) ============
            const isWhitelisted = await getWhatsappWhitelist(numberPhone)
            defaultLogger.info('Verificación de whitelist', {
                userId, numberPhone, name, isWhitelisted,
                action: 'whitelist_verification',
                file: 'chatbot.js'
            })
            if (isWhitelisted) {
                userBuffers[userId] = []
                defaultLogger.info('Usuario en whitelist, finalizando flujo', {
                    userId, numberPhone, name,
                    action: 'whitelist_end_flow',
                    file: 'chatbot.js'
                })
                return endFlow()
            }

            const botStatus = await whatsappStatus()
            defaultLogger.info('Estado global del bot', {
                userId, numberPhone, name, botStatus,
                action: 'global_status_check',
                file: 'chatbot.js'
            })
            if (botStatus && !botStatus.status) {
                userBuffers[userId] = []
                await postWhatsappConversation(numberPhone, ctx.body, "")
                defaultLogger.info('Bot desactivado globalmente', {
                    action: 'global_status_end_flow',
                    file: 'chatbot.js'
                })
                return endFlow()
            }

            let userStatus = await getWhatsapp(numberPhone, { name, profilePictureUrl })
            defaultLogger.info('Estado del usuario', {
                userId, numberPhone, name, userStatus,
                action: 'user_status_check',
                file: 'chatbot.js'
            })

             if (userStatus && !userStatus.status) {
                userBuffers[userId] = []
                await postWhatsappConversation(numberPhone, ctx.body, "")
                defaultLogger.info('Usuario desactivado', {
                    userId, numberPhone, name,
                    action: 'user_disabled_end_flow',
                    file: 'chatbot.js'
                })
                return endFlow()
            }

            // Actualizar usuario si es NUEVO (antes solo se hacía en segunda acción)
            if (!userStatus) {
                 await putWhatsapp(numberPhone, name, true, profilePictureUrl)
                defaultLogger.info('Nuevo usuario registrado', {
                    userId, numberPhone, name, newUserStatus: userStatus,
                    action: 'new_user_registration',
                    file: 'chatbot.js'
                })
            }
           

            // Alarma
            const shouldEndFlow = await processAlarm(ctx, numberPhone, name, provider, ctx.body, "user")
            if (shouldEndFlow) return endFlow()

            // TIMEOUT_MS para legacy fallback cuando conversationVersion <= 0.
            // Se toma de SILENCE_TEXT_AUDIO_SECONDS (fijo o rango aleatorio)
            // para respetar la misma ventana que la coordinación compartida.
            TIMEOUT_MS = resolveSilenceTextAudioWaitMs()

            // ===== HISTORIAL =====
            // RESET POR SALUDO: si el usuario escribe un saludo puro
            // (hola, buenas noches, etc.), ignoramos el historial previo
            // para que la IA no asuma pedidos/contexto de conversaciones
            // pasadas (que pueden incluir mensajes del dueño del WhatsApp
            // marcados como IA).
            const isGreetingReset = isGreetingResetTrigger(ctx.body)
            if (isGreetingReset) {
                defaultLogger.info('Saludo detectado → RESET de historial (nueva conversación)', {
                    userId, numberPhone, name,
                    messageBody: ctx.body,
                    action: 'history_greeting_reset',
                    file: 'chatbot.js'
                })
                await state.update({ history: [] })
            } else {
                const historyGlobalStatus = state.getMyState()?.history ?? []
                if (historyGlobalStatus.length <= 0) {
                    const historyDB = await getWhatsappConversation(numberPhone);
                    defaultLogger.info('Historial de conversación recuperado de la base de datos', {
                        userId, numberPhone, name,
                        historyLength: historyDB?.length || 0,
                        action: 'history_db_retrieved',
                        file: 'chatbot.js'
                    })
                    defaultLogger.info('Estado actualizado con el historial de conversación', {
                        userId, numberPhone, name,
                        action: 'history_state_updated',
                        file: 'chatbot.js'
                    })
                    await state.update({ history: historyDB })
                }
            }

            // ===== KEEP-ALIVE PRESENCIA "escribiendo…" =====
            // WhatsApp borra composing tras ~15s. Refrescamos cada 10s
            // hasta que termine el flujo (polling + IA + respuesta).
            const presence = startPresenceKeepAlive(provider, ctx.key.remoteJid, {
                presenceType: 'composing', file: 'chatbot.js'
            })
            const stopPresenceSafe = async () => {
                try {
                    // Esperar ~5s para que el mensaje de respuesta se muestre
                    // después del estado "escribiendo" (mejor UX).
                    await new Promise(resolve => setTimeout(resolve, 5000))
                } catch (_) {}
                try { await presence.stop() } catch (_) {}
            }

            // =================== PROCESAR RESPUESTA (antes "segunda acción") ===================
            defaultLogger.info('Iniciando etapa de respuesta (texto - único addAction)', {
                userId, numberPhone, name, messageBody: ctx.body,
                action: 'response_stage_start',
                file: 'chatbot.js'
            })

            // ============================================================
            // GUARD DE RÁFAGA VIVA (evita respuestas duplicadas).
            // REGLA NEGOCIO: imagen -> texto/audio DENTRO 45s debe generar
            // 1 SOLA RESPUESTA UNIFICADA, no 2 separadas.
            // Si isRafagaVivaActive=true (múltiples mensajes/tipos mixtos o
            // dentro ventana 45s con >1 msg), aunque myVersion<=0 NO usamos
            // el legacy directo; forzamos camino coordinado con waitForTurn
            // para esperar y que un flujo adquiera solo 1 turno.
            // ============================================================
            let forceCoordinated = false
            let rafagaInfo = null
            if (Number(myVersion || 0) <= 0) {
                rafagaInfo = isRafagaVivaActive(numberPhone, { file: 'chatbot.js' })
                if (rafagaInfo && rafagaInfo.active) {
                    forceCoordinated = true
                    // Levantamos myVersion a 1 (fake) para que entre else (camino coordinado).
                    myVersion = Number(getCurrentVersion(numberPhone) || 1)
                    if (!myVersion) myVersion = 1
                    defaultLogger.info('Chatbot texto: ráfaga viva detectada. Forzando camino coordinado (no legacy) para unificar en 1 respuesta.', {
                        userId, numberPhone, name,
                        newCoordinatedVersion: myVersion,
                        rafagaDetail: {
                            bufferCount: rafagaInfo.bufferCount,
                            uniqueTypes: rafagaInfo.uniqueTypes,
                            sinceLastMs: rafagaInfo.sinceLastMs
                        },
                        action: 'chatbot_rafaga_viva_force_coordinated_path',
                        file: 'chatbot.js'
                    })
                }
            }

            if (Number(myVersion || 0) <= 0) {
                // ---- LEGACY FALLBACK (sin coordinación) ----
                userTimeouts[userId] = setTimeout(async () => {
                    const combinedMessages = userBuffers[userId].join(' ')
                    userBuffers[userId] = []
                    const greetingResetHere = isGreetingResetTrigger(combinedMessages)
                    const newHistory = greetingResetHere ? [] : (state.getMyState()?.history ?? [])
                    if (greetingResetHere) {
                        defaultLogger.info('Saludo en mensaje combinado → RESET historial (legacy texto)', {
                            userId, numberPhone, name, combinedMessages,
                            action: 'history_greeting_reset_legacy',
                            file: 'chatbot.js'
                        })
                    }
                    newHistory.push({ role: 'user', content: combinedMessages })
                    defaultLogger.info('Procesando mensajes acumulados (legacy fallback texto)', {
                        userId, numberPhone, name, combinedMessages, history: newHistory,
                        action: 'processing_messages_legacy',
                        file: 'chatbot.js'
                    })
                    const response = await run(name, newHistory, combinedMessages, numberPhone)
                    // ✅ MARCAR LEÍDO SÓLO AQUÍ (después de IA, antes de enviar respuesta)
                    try { await provider.vendor.readMessages([ctx.key]) } catch (_) {}
                    await respondAndFinalize(response, combinedMessages, name, numberPhone, userId, ctx, provider, flowDynamic, state)
                    await stopPresenceSafe()
                }, TIMEOUT_MS)
                // Para legacy: el timeout corre en microtask; finally debe esperar
                // que el timer fire sin colgar. Para no romper el flujo, si existe
                // timeout activo, dejamos que finally pare el keep-alive después
                // de un pequeño grace; keep-alive seguirá refrescando mientras.
            } else {
                // ===== COORDINACIÓN COMPARTIDA (polling con waitForTurn) =====
                const myState = state.getMyState() || {}
                const flowVersion = Number(myState.conversationVersion || myVersion || 0)
                const myEntryId = myState.conversationEntryId || null

                const turn = await waitForTurn(numberPhone, {
                    flowVersion,
                    flowType: 'text',
                    flowId: `text_${myEntryId || ''}`,
                    file: 'chatbot.js'
                })
                if (!turn.acquired) {
                    defaultLogger.info('Flujo texto cede turno (invalidado)', {
                        userId, numberPhone, name,
                        flowVersion,
                        finalVersion: turn.finalVersion,
                        cancelReason: turn.cancelReason,
                        action: 'conversation_text_cede',
                        file: 'chatbot.js'
                    })
                    userBuffers[userId] = []
                    if (userTimeouts[userId]) { clearTimeout(userTimeouts[userId]); userTimeouts[userId] = null }
                    await stopPresenceSafe()
                    return endFlow()
                }

                const combinedInput = turn.combinedInput || userBuffers[userId].join(' ')
                userBuffers[userId] = []
                if (userTimeouts[userId]) { clearTimeout(userTimeouts[userId]); userTimeouts[userId] = null }

                const greetingResetHere = isGreetingResetTrigger(combinedInput)
                const newHistory = greetingResetHere ? [] : (state.getMyState()?.history ?? [])
                if (greetingResetHere) {
                    defaultLogger.info('Saludo en mensaje combinado → RESET historial (coordinado texto)', {
                        userId, numberPhone, name, combinedInput,
                        action: 'history_greeting_reset_coordinated',
                        file: 'chatbot.js'
                    })
                }
                newHistory.push({ role: 'user', content: combinedInput })

                defaultLogger.info('Procesando mensajes acumulados (coordinación compartida texto)', {
                    userId, numberPhone, name,
                    flowVersion,
                    combinedInput,
                    combinedLength: String(combinedInput).length,
                    historyLength: newHistory.length,
                    action: 'processing_messages_shared_text',
                    file: 'chatbot.js'
                })

                defaultLogger.info('Inicio consulta IA (texto, coordinado)', {
                    userId, numberPhone, name,
                    flowVersion,
                    combinedLength: String(combinedInput).length,
                    action: 'conversation_ai_request_start',
                    file: 'chatbot.js'
                })
                const response = await run(name, newHistory, combinedInput, numberPhone)
                defaultLogger.info('Respuesta del modelo obtenida (texto, coordinado). FLUJO COMPROMETIDO: NO INVALIDAR POR NADA, RESPONDER SIEMPRE', {
                    userId, numberPhone, name,
                    flowVersion,
                    modelResponse: response,
                    action: 'conversation_ai_response_done',
                    note: 'DESPUÉS DE ESTE PUNTO, NO HAY 2ª VALIDACIÓN, SE RESPONDE OBLIGATORIAMENTE',
                    file: 'chatbot.js'
                })

                // ✅ REGLA DE NEGOCIO: no hay 2ª validación isStillMyTurn aquí.
                //    Si llegamos hasta aquí con respuesta IA, se envía sí o sí.
                // ✅ MARCAR LEÍDO SÓLO AQUÍ (después de run, antes de enviar respuesta)
                try { await provider.vendor.readMessages([ctx.key]) } catch (_) {}

                // 🔴 LIMPIEZA CON LA VERSIÓN REAL ADQUIRIDA (NO la de nacimiento).
                // turn.finalVersion = conv.version en el momento de adquirir el turno.
                // Si usáramos flowVersion (versión de nacimiento, p.ej. 1) cuando el
                // buffer ya creció a 4 (mensajes enviados por separado), clearConversation
                // "preservaría" los mensajes 2,3,4 (ya respondidos) y los reinyectaría
                // en el siguiente combinedInput → respuestas duplicadas con mensajes viejos.
                await respondAndFinalize(response, combinedInput, name, numberPhone, userId, ctx, provider, flowDynamic, state, turn.finalVersion)
                await stopPresenceSafe()
            }
        } catch (error) {
            defaultLogger.error('Error en flujo texto (único addAction)', {
                userId: ctx.key.remoteJid,
                numberPhone: ctx.host,
                name: ctx?.pushName,
                error: error.message,
                stack: error.stack,
                context: ctx,
                file: 'chatbot.js'
            })
        } finally {
            try {
                // Mantener "escribiendo" hasta que el flow termine.
                // El stopPresenceSafe ya se llama en las ramas exitosas;
                // en finally aseguramos una parada extra defensiva sin sleep
                // (no bloqueamos el finally con 5s más; presence.stop() envía paused).
                await (async () => {
                    try {
                        if (provider?.vendor?.sendPresenceUpdate && ctx?.key?.remoteJid) {
                            await provider.vendor.sendPresenceUpdate('paused', ctx.key.remoteJid)
                        }
                    } catch (_) {}
                })()
            } catch (_) { /* no-op: vendor puede estar desconectado */ }
        }
    })


const displayFile = async (whatsappPrompt, provider,numberPhone) => {
    try{
    const hasValidMenuUrl = whatsappPrompt.url_menu &&
        whatsappPrompt.url_menu !== "" &&
        whatsappPrompt.url_menu !== "NA"
    if (hasValidMenuUrl) {
        await provider.sendMessage(numberPhone, "", { media: whatsappPrompt.url_menu })
    }
    } catch (error) {
        defaultLogger.error('Error en displayFile', {
            numberPhone: numberPhone,
            error: error.message,
            stack: error.stack,
            action: 'displayFile_error',
            file: 'chatbot.js'
        })
    }
}

/**
 * Función común: enviar respuesta al usuario, procesar orden si detecta "datos recibidos",
 * actualizar historial, enviar saludo/menú si corresponde, y SOLO AL FINAL limpiar buffer.
 * @param {number|undefined} flowVersion Si está presente, se usa para 2ª validación y limpieza coordinada.
 */
const respondAndFinalize = async (response, combinedMessages, name, numberPhone, userId, ctx, provider, flowDynamic, state, flowVersion) => {
    const st = state.getMyState() || {}
    const newHistory = (st.history ?? []).slice()

    // Chequear duplicado IA
    if (newHistory.length >= 2 &&
        newHistory[newHistory.length - 2].role === 'assistant' &&
        newHistory[newHistory.length - 2].content === response) {
        defaultLogger.info('Mensaje duplicado OpenIA, ignorando...', {
            userId, numberPhone, name,
            action: 'duplicate_message_openia',
            file: 'chatbot.js'
        })
        if (flowVersion !== undefined) {
            defaultLogger.info('(Coordinado) Flujo se detiene por duplicado pero NO limpia buffer', {
                flowVersion, numberPhone, action: 'conversation_text_duplicate_no_clear', file: 'chatbot.js'
            })
        }
        return { duplicated: true }
    }

    // Procesar orden "datos recibidos"
    let messages = [response]
    if (response.toLowerCase().includes("datos recibidos")) {
        messages = splitMobilePayment(response)
        const whatsappPrompt = await promptGetWhatsapp(combinedMessages);
        if (whatsappPrompt.products_dynamic) {
            const updatePrompt = await runUpdatePromptServicesProduct(response);
            defaultLogger.info('Prompt actualizado', {
                userId, numberPhone, name, updatePrompt,
                action: 'update_prompt_complete', file: 'chatbot.js'
            });
            const responseUpdateProductWhatsapp = await promptUpdateProductWhatsapp(updatePrompt);
            defaultLogger.info('Respuesta de actualización de producto prompt', {
                userId, numberPhone, name, responseUpdateProductWhatsapp,
                action: 'product_update_response', file: 'chatbot.js'
            });
        }
        const orderConfirmation = await putWhatsappOrderConfirmation(name, numberPhone, response, "pending_payment")
        defaultLogger.info('Orden procesada', {
            userId, numberPhone, name, response, orderConfirmation,
            action: 'order_processing', file: 'chatbot.js'
        })
        await putWhatsapp(numberPhone, name, false)

    }else{
        // Alarm IA
        const shouldEndFlow = await processAlarm(ctx, numberPhone, name, provider, response, "IA")
        if (shouldEndFlow) return { alarm: true }
    }

    // Saludo / menú
    const greetings = ['hola', 'como esta', 'buenos dias', 'buenas tardes', 'buenas noches']
    if (greetings.some(greeting => String(ctx.body || '').toLowerCase().includes(greeting))) {
        const whatsappPrompt = await promptGetWhatsapp(String(ctx.body || '').toLowerCase().trim())
        await displayFile(whatsappPrompt, provider, numberPhone)
    }

    defaultLogger.info('Enviando respuesta final al usuario', {
        numberPhone,
        userId,
        responseLength: String(response).length,
        flowVersion: flowVersion !== undefined ? flowVersion : 'legacy',
        responsePreview: String(response).slice(0, 200),
        action: flowVersion !== undefined ? 'conversation_text_response_sending' : 'response_sending',
        file: 'chatbot.js'
    })

    // Enviar respuesta
    for (const message of messages) {
        if (numberPhone.length <= 11) {
            defaultLogger.info('Enviando chunk por provider.sendMessage', {
                numberPhone, numberPhoneLength: numberPhone.length, chunk: message,
                file: 'chatbot.js'
            })
            await provider.sendMessage(numberPhone, message, { media: null })
        } else {
            defaultLogger.info('Enviando chunk por flowDynamic', {
                numberPhone, numberPhoneLength: numberPhone.length, chunk: message,
                file: 'chatbot.js'
            })
            await flowDynamic(message)
        }
    }

    // Actualizar historial (role assistant)
    // Asegurar que el role user ya está (en legacy no lo garantizamos pero aquí lo hacemos)
    if (newHistory.length === 0 || newHistory[newHistory.length - 1].role !== 'user' || newHistory[newHistory.length - 1].content !== combinedMessages) {
        newHistory.push({ role: 'user', content: combinedMessages })
    }
    newHistory.push({ role: 'assistant', content: response })
    if (newHistory.length > 20) newHistory.splice(0, 2)
    await state.update({ history: newHistory })

    // ============== LIMPIAR BUFFER COORDINADO (solo después de enviar OK) ==============
    if (flowVersion !== undefined) {
        clearConversationAfterResponse(numberPhone, {
            finalVersion: flowVersion,
            file: 'chatbot.js'
        })
    }

    defaultLogger.info('Respuesta enviada correctamente', {
        numberPhone,
        userId,
        flowVersion: flowVersion !== undefined ? flowVersion : 'legacy',
        historyLength: newHistory.length,
        action: flowVersion !== undefined ? 'conversation_text_response_sent' : 'response_sent',
        file: 'chatbot.js'
    })

    return { ok: true }
}

function hasOnlyEmoji(str) {
    // Eliminar espacios por si el usuario pone espacios antes o después
    const texto = str.trim();
  
    // Verifica que la longitud del string en puntos de código sea 1
    const codePoints = [...texto];
    if (codePoints.length !== 1) return false;
  
    // Obtener el código Unicode del único carácter
    const code = codePoints[0].codePointAt(0);
  
    // Rango básico de emojis (puedes ampliarlo si necesitas más cobertura)
    return (
      (code >= 0x1F600 && code <= 0x1F64F) || // Emoticonos
      (code >= 0x1F300 && code <= 0x1F5FF) || // Símbolos y pictogramas
      (code >= 0x1F680 && code <= 0x1F6FF) || // Transporte/mapas
      (code >= 0x1F1E6 && code <= 0x1F1FF) || // Banderas
      (code >= 0x2600 && code <= 0x26FF) ||   // Símbolos diversos
      (code >= 0x2700 && code <= 0x27BF) ||   // Otros símbolos
      (code >= 0x1F900 && code <= 0x1F9FF) || // Emoji adicionales
      (code >= 0x1FA70 && code <= 0x1FAFF)    // Emoji nuevos
    );
  }

// Process alarms through dedicated method
const processAlarm = async (ctx, numberPhone, name, provider, question, UserOrIA) => {
    const hasAlarm = await regexAlarm(question)
    defaultLogger.info('Verificación de alarma', {
        userId: ctx.key.remoteJid,
        numberPhone,
        name,
        messageBody: question,
        hasAlarm,
        action: 'alarm_check',
        file: 'chatbot.js'
    })

    if (hasAlarm) {

        if (UserOrIA === "user") {
            await postWhatsappConversation(numberPhone, question, "");
        } /*else {
            await postWhatsappConversation(numberPhone, "", question);
        }*/
        
        const alarmResponse = await putWhatsappEmailVendor(numberPhone, name, ctx.body)
        defaultLogger.info('Procesamiento de alarma', {
            numberPhone,
            name,
            message: ctx.body,
            alarmResponse,
            action: 'alarm_processing',
            file: 'chatbot.js'
        })

        const message = UserOrIA === "user" ? "Gracias por tu mensaje. En breve nos pondremos en contacto contigo." : question

        const responseMessage = alarmResponse
            ? message
            : "Lo sentimos, pero no tenemos personal disponible en este momento."

        await provider.sendMessage(numberPhone,responseMessage, { media: null})

        await putWhatsapp(numberPhone, name, false)
        return true
    }
    return false
}

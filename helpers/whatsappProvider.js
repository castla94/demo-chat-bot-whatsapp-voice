import { BaileysProvider } from '@builderbot/provider-baileys';
import { DisconnectReason, S_WHATSAPP_NET } from '@whiskeysockets/baileys';

const PROBE_INTERVAL_MS = 60_000;
const PROBE_TIMEOUT_MS = 15_000;
const MAX_MISSED_PROBES = 2;

export class WhatsappProvider extends BaileysProvider {
    // BuilderBot 1.4.4 limita los reintentos a diez. Su espera sigue
    // aumentando hasta 30 s (antes de aplicar la variación aleatoria).
    maxReconnectAttempts = Infinity;

    shouldReconnect(statusCode) {
        return super.shouldReconnect(statusCode ?? DisconnectReason.connectionClosed);
    }

    attachSocketListeners(socket, saveCreds) {
        this.retryClosedSocket = undefined;
        socket.ev.on('connection.update', ({ connection, lastDisconnect }) => {
            if (socket !== this.vendor || connection !== 'close') return;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            if (this.shouldReconnect(statusCode)) this.retryClosedSocket = socket;
        });
        super.attachSocketListeners(socket, saveCreds);
        this.watchSocket(socket);
    }

    watchSocket(socket) {
        let timer;
        let active = false;
        let missedProbes = 0;
        const isCurrent = () => active && !this.isCleaned && this.vendor === socket;
        const stop = () => {
            active = false;
            clearTimeout(timer);
        };
        const schedule = () => {
            timer = setTimeout(probe, PROBE_INTERVAL_MS);
            timer.unref?.();
        };
        const probe = async () => {
            if (!isCurrent()) return;
            let reply;
            try {
                if (socket.ws.isOpen) {
                    reply = await socket.query({
                        tag: 'iq',
                        attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'w:p' },
                        content: [{ tag: 'ping', attrs: {} }],
                    }, PROBE_TIMEOUT_MS);
                }
            } catch {
                // Un ping fallido cuenta igual que una respuesta vacía.
            }
            if (!isCurrent()) return;
            missedProbes = reply ? 0 : missedProbes + 1;
            if (missedProbes < MAX_MISSED_PROBES) {
                schedule();
                return;
            }

            stop();
            const error = new Error('WhatsApp no respondió a dos comprobaciones consecutivas');
            error.output = { statusCode: DisconnectReason.connectionLost };
            this.logger.log(`[Baileys] ${error.message}; iniciando reconexión`);
            try {
                await socket.end(error);
            } catch (closeError) {
                this.logger.error('[Baileys] Error al cerrar el socket sin respuesta:', closeError);
            }
        };
        socket.registerSocketEndHandler(stop);
        socket.ev.on('connection.update', ({ connection }) => {
            if (connection === 'open' && !active && this.vendor === socket && !this.isCleaned) {
                active = true;
                missedProbes = 0;
                schedule();
            } else if (connection === 'close') {
                stop();
            }
        });
    }

    async reconnectVendor() {
        await super.reconnectVendor();
        // Si falló la creación o el nuevo socket cerró durante el intento,
        // el guard de BuilderBot pudo omitir el siguiente reintento.
        if (this.retryClosedSocket && this.retryClosedSocket === this.vendor) {
            await this.delayedReconnect();
        }
    }
}

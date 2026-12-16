/**
 * Emulator control packets over pypkjs's phone WebSocket: opcode 0x0b, protocol, payload. These are the
 * same packets that `pebble emu-bt-connection` and `pebble emu-button` send (libpebble2's qemu protocol),
 * but pebble-tool first waits for an answer of the watch. While the phone is "disconnected", the frozen
 * 4.3 firmware (aplite, basalt, chalk, diorite) does not answer, so pebble-tool can never connect it again
 * and cannot press a button. Accelerometer values chosen in the panel go this way too: the same packet as
 * `pebble emu-accel`, but without a pebble-tool process for every position of a drag.
 * Everything else still goes through pebble-tool.
 */
const RELAY_QEMU = 0x0b, PHONE_INFO = 0x06;
const QEMU_BLUETOOTH_CONNECTION = 3, QEMU_ACCEL = 6, QEMU_BUTTON = 8;
const BUTTON_MASK = { back: 1, up: 2, select: 4, down: 8 } as const;

/** One packet, then a pause before the next one. */
export interface QemuPacket { protocol: number; data: number[]; pauseMs?: number }

const RELAY_WATCH = 0x01, APP_RUN_STATE = 0x34, APP_RUN_STATE_START = 0x01;
/**
 * Pebble protocol AppRunState "start" for an app (the packet libpebble2's installer sends), relayed as is to
 * the watch (pypkjs opcode 0x01). The watch ignores it when that app already runs.
 */
export function appLaunchMessage(uuid: string): Uint8Array<ArrayBuffer> {
    const id = Buffer.from(uuid.replace(/-/g, ''), 'hex');
    if (id.length !== 16 || !/^[0-9a-f-]+$/i.test(uuid)) { throw new Error(`Not an app UUID: ${uuid}`); }
    return Uint8Array.of(RELAY_WATCH, 0, 1 + id.length, 0, APP_RUN_STATE, APP_RUN_STATE_START, ...id);
}

export const phoneConnectionPackets = (connected: boolean): QemuPacket[] => [{ protocol: QEMU_BLUETOOTH_CONNECTION, data: [connected ? 1 : 0] }];
export const buttonPackets = (button: keyof typeof BUTTON_MASK, durationMs: number): QemuPacket[] =>
    [{ protocol: QEMU_BUTTON, data: [BUTTON_MASK[button]], pauseMs: durationMs }, { protocol: QEMU_BUTTON, data: [0] }];

/** The buttons held down from now on (none releases all): the firmware repeats and long-presses as on a watch. */
export const buttonStatePackets = (held: Iterable<keyof typeof BUTTON_MASK>): QemuPacket[] =>
    [{ protocol: QEMU_BUTTON, data: [[...held].reduce((mask, b) => mask | BUTTON_MASK[b], 0)] }];

/** One accelerometer sample (milli-g, big-endian), which the watch then keeps reporting. */
export const accelPackets = ({ x, y, z }: { x: number; y: number; z: number }): QemuPacket[] =>
    [{ protocol: QEMU_ACCEL, data: [1, ...[x, y, z].flatMap(v => [(v >> 8) & 0xff, v & 0xff])] }];

const PLUGIN_COMMAND = 0x0d;
/** pypkjs's plugin commands: those `pebble plugins` uses, and replacing the readings of one built-in source. */
export const PLUGIN_SET_READINGS = 1, PLUGIN_LIST = 2, PLUGIN_REMOVE = 3;

/** One plugin command. Resolves with pypkjs's answer (JSON text, or empty), which is its acknowledgement; rejects with its reason otherwise. */
export async function pluginRequest(port: number, command: number, body = '', timeoutMs = 10_000): Promise<string> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
    socket.binaryType = 'arraybuffer';
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await new Promise<string>((resolve, reject) => {
            const fail = () => reject(new Error('The connection to the emulator\'s phone simulator (pypkjs) failed.'));
            timer = setTimeout(() => reject(new Error('The emulator\'s phone simulator (pypkjs) did not answer.')), timeoutMs);
            socket.addEventListener('error', fail);
            socket.addEventListener('close', fail);
            socket.addEventListener('message', e => {
                const data = e.data instanceof ArrayBuffer ? Buffer.from(e.data) : undefined;
                if (data?.[0] !== PLUGIN_COMMAND) { return; }
                const text = data.toString('utf8', 2);
                if (data[1] === 0) { resolve(text); } else { reject(new Error(text || 'pypkjs refused the plugin command.')); }
            });
            socket.addEventListener('open', () => socket.send(Buffer.concat([Buffer.from([PLUGIN_COMMAND, command]), Buffer.from(body, 'utf8')])));
        });
    } finally {
        clearTimeout(timer);
        socket.close();
    }
}

/** Sends QEMU packets, or ready pypkjs messages (appLaunchMessage), in order, and waits until pypkjs handled them. */
export async function relayToEmulator(port: number, packets: (QemuPacket | Uint8Array<ArrayBuffer>)[], timeoutMs = 10_000): Promise<void> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`);
    socket.binaryType = 'arraybuffer';
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            const fail = () => reject(new Error('The connection to the emulator\'s phone simulator (pypkjs) failed.'));
            timer = setTimeout(() => reject(new Error('The emulator\'s phone simulator (pypkjs) did not answer.')), timeoutMs + packets.reduce((ms, p) => ms + ((p instanceof Uint8Array ? 0 : p.pauseMs) ?? 0), 0));
            socket.addEventListener('error', fail);
            socket.addEventListener('close', fail);
            let asked = false;
            socket.addEventListener('message', e => {
                // pypkjs handles messages in order, so its answer to the last one covers the others. A phone-info
                // message that comes before that request (pypkjs may send one on its own) answers nothing of ours.
                if (asked && e.data instanceof ArrayBuffer && new Uint8Array(e.data)[0] === PHONE_INFO) { resolve(); }
            });
            socket.addEventListener('open', async () => {
                for (const p of packets) {
                    if (p instanceof Uint8Array) { socket.send(p); continue; }
                    socket.send(Uint8Array.of(RELAY_QEMU, p.protocol, ...p.data));
                    if (p.pauseMs) { await new Promise(r => setTimeout(r, p.pauseMs)); }
                }
                asked = true;
                socket.send(Uint8Array.of(PHONE_INFO));
            });
        });
    } finally {
        clearTimeout(timer);
        socket.close();
    }
}

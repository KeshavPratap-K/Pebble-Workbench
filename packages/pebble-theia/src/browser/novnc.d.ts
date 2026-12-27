// Minimal typing for the parts of noVNC 1.5.0's RFB client (CommonJS lib build) used here (the package ships no types).
declare module '@novnc/novnc/lib/rfb.js' {
    export default class RFB extends EventTarget {
        constructor(target: HTMLElement, urlOrChannel: string | WebSocket, options?: { shared?: boolean; wsProtocols?: string[] });
        viewOnly: boolean;
        scaleViewport: boolean;
        clipViewport: boolean;
        resizeSession: boolean;
        focusOnClick: boolean;
        background: string;
        disconnect(): void;
        /** Internal, see PebbleEmulatorWidget.touch. */
        readonly _sock: unknown;
        /** Internal, see PebbleEmulatorWidget.connectVnc. */
        readonly _display: { flip(...args: unknown[]): void };
        static messages: { pointerEvent(sock: unknown, x: number, y: number, buttonMask: number): void };
    }
}

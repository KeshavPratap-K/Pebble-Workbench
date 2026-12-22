import { GifEncoder } from './gif.js';

/** The longest recording. */
export const RECORDING_MAX_MS = 60_000;
/** A recording ends early at this size, so a minute of noise cannot fill the memory. */
export const RECORDING_MAX_BYTES = 32 * 1024 * 1024;
/** 20 pictures a second: whole 1/100 s delays, and more than the emulator usually draws. */
const SAMPLE_MS = 50;

/** File name of a screenshot or recording in the project's `screenshots` folder: platform and UTC time. */
export function screenFileName(platform: string, extension: 'png' | 'gif', now = new Date()): string {
    return `${platform}-${now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}.${extension}`;
}

/** 7 s as 0:07. */
export function formatElapsed(ms: number): string {
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Makes the pixels outside a round screen transparent, the same ones as `pebble screenshot` does (the rows of
 * chalk's and gabbro's display drivers, which round differently).
 */
export function maskRound(pixels: Uint32Array, size: number): void {
    const r = size / 2;
    for (let y = 0; y < size; y++) {
        const row = Math.min(y, size - 1 - y);
        const skip = size === 180 ? Math.floor(r - Math.sqrt(r * r - (r - row - 1) ** 2)) : Math.round(r - Math.sqrt(r * r - (r - row - 0.5) ** 2));
        pixels.fill(0, y * size, y * size + skip);
        pixels.fill(0, (y + 1) * size - skip, (y + 1) * size);
    }
}

export interface RecordingSource {
    width: number;
    height: number;
    /** The screen now (see GifEncoder for the format), or undefined once it is not shown any more. */
    grab(): Uint32Array | undefined;
}

/** Why a recording ended: the user, the longest time, the largest size, or the screen that went away. */
export type RecordingEnd = 'user' | 'length' | 'size' | 'lost';

export interface FinishedRecording { gif: Uint8Array; ms: number; end: RecordingEnd; }

/** Time as the recorder sees it; replaced in tests. */
export interface RecordingClock {
    now(): number;
    /** Calls `run` every `ms` until the returned function is called. */
    every(ms: number, run: () => void): () => void;
}

/**
 * One recording at a time, idle or recording and nothing in between: every end, also an error while reading the
 * screen, goes through `stop`, which hands over what was recorded at once.
 */
export class ScreenRecorder {
    protected current: { source: RecordingSource; gif: GifEncoder; startedAt: number; cancel: () => void } | undefined;

    constructor(
        protected readonly clock: RecordingClock,
        /** Gets every recording, in the same tick as it ends. */
        protected readonly finished: (recording: FinishedRecording) => void,
        protected readonly maxBytes = RECORDING_MAX_BYTES,
    ) { }

    /** Milliseconds recorded so far; undefined while idle. */
    get elapsed(): number | undefined {
        return this.current && Math.max(0, Math.min(RECORDING_MAX_MS, this.clock.now() - this.current.startedAt));
    }

    /** False when a recording runs already or the screen is not shown. */
    start(source: RecordingSource): boolean {
        const first = this.current ? undefined : source.grab();
        if (!first) { return false; }
        const gif = new GifEncoder(source.width, source.height);
        gif.add(first, 0);
        this.current = { source, gif, startedAt: this.clock.now(), cancel: this.clock.every(SAMPLE_MS, () => this.sample()) };
        return true;
    }

    /** Does nothing while idle. */
    stop(end: RecordingEnd = 'user'): void {
        const recording = this.current, ms = this.elapsed;
        if (!recording || ms === undefined) { return; }
        this.current = undefined;
        recording.cancel();
        this.finished({ gif: recording.gif.finish(ms), ms, end });
    }

    protected sample(): void {
        const { current, elapsed } = this;
        if (!current || elapsed === undefined) { return; }
        if (elapsed >= RECORDING_MAX_MS) { this.stop('length'); return; }
        let pixels: Uint32Array | undefined;
        try { pixels = current.source.grab(); } catch { /* As when the screen is gone. */ }
        if (!pixels) { this.stop('lost'); return; }
        current.gif.add(pixels, elapsed);
        if (current.gif.size > this.maxBytes) { this.stop('size'); }
    }
}

/**
 * Progress of Runtime Setup's long steps, from what the tools themselves report: apt's machine-readable status
 * (APT::Status-Fd, passed on by provision.sh as "@@apt" lines), pebble-tool's download bar ("@@out" lines) and the
 * validator's rows. Pure: times are passed in, nothing is read or run here.
 *
 * Time left is an estimate from the progress so far (elapsed time over the fraction done, smoothed); it is only
 * given once enough of the step has run to say something.
 */

export interface StepProgress {
    /** 0..1 of the step. */
    fraction?: number;
    /** A measured transfer, when the step is one. */
    bytes?: number;
    total?: number;
    bytesPerSecond?: number;
    etaSeconds?: number;
    message?: string;
}

/** Bytes per second over the last few seconds of samples. */
export class RateMeter {
    protected samples: [number, number][] = [];
    constructor(readonly windowMs = 10_000) { }

    add(now: number, bytes: number): void {
        const last = this.samples[this.samples.length - 1];
        if (last && bytes < last[1]) { this.samples = []; }
        this.samples.push([now, bytes]);
        while (this.samples.length > 2 && now - this.samples[0][0] > this.windowMs) { this.samples.shift(); }
    }

    rate(): number | undefined {
        if (this.samples.length < 2) { return undefined; }
        const [t0, b0] = this.samples[0];
        const [t1, b1] = this.samples[this.samples.length - 1];
        return t1 - t0 >= 2000 && b1 > b0 ? Math.round((b1 - b0) * 1000 / (t1 - t0)) : undefined;
    }

    reset(): void { this.samples = []; }
}

/** Seconds left from the fraction done and the time it took; undefined until there is enough to go on. */
export class EtaEstimator {
    protected smoothed?: number;
    constructor(protected readonly startedAt: number, readonly minFraction = 0.02, readonly minElapsedMs = 15_000) { }

    update(fraction: number, now: number): number | undefined {
        if (fraction >= 1) { return 0; }
        const elapsed = now - this.startedAt;
        if (fraction < this.minFraction || elapsed < this.minElapsedMs) { return undefined; }
        const raw = elapsed / 1000 * (1 - fraction) / fraction;
        this.smoothed = this.smoothed === undefined ? raw : this.smoothed * 0.8 + raw * 0.2;
        return Math.max(1, Math.round(this.smoothed));
    }
}

export type AptPhase = 'update' | 'upgrade' | 'install';

/**
 * The share of the APT step that each part takes, from the reference run's downloads (36 MB of package lists,
 * 11 MB of upgrades, 232 MB of packages) and its unpacking. Only for sizing the bar; the numbers in it are apt's.
 */
const APT_PARTS: Record<AptPhase, { download: [number, number]; install?: [number, number] }> = {
    update: { download: [0, 0.12] },
    upgrade: { download: [0.12, 0.17], install: [0.17, 0.25] },
    install: { download: [0.25, 0.8], install: [0.8, 1] },
};

const APT_LABEL: Record<AptPhase, { download: string; install: string }> = {
    update: { download: 'Updating the package lists', install: 'Updating the package lists' },
    upgrade: { download: 'Downloading updates', install: 'Installing updates' },
    install: { download: 'Downloading packages', install: 'Installing packages' },
};

const MB = 1_000_000;
const mb = (n: number) => `${(n / MB).toFixed(n < 10 * MB ? 1 : 0)} MB`;

/** "@@apt" lines without the prefix: "<phase> dlstatus:...", "<phase> pmstatus:..." or "<phase> size <bytes>". */
export class AptProgress {
    protected fraction = 0;
    protected phase?: AptPhase;
    protected sizes = new Map<AptPhase, number>();
    protected readonly rate = new RateMeter();
    protected readonly eta: EtaEstimator;

    constructor(startedAt: number) { this.eta = new EtaEstimator(startedAt); }

    feed(line: string, now: number): StepProgress | undefined {
        const m = /^(update|upgrade|install) (.*)$/.exec(line.trim());
        if (!m) { return undefined; }
        const phase = m[1] as AptPhase;
        if (phase !== this.phase) { this.phase = phase; this.rate.reset(); }
        const size = /^size (\d+)$/.exec(m[2]);
        if (size) { this.sizes.set(phase, Number(size[1])); return undefined; }
        // dlstatus:<item>:<percent>:<text> while downloading, pmstatus:<package>:<percent>:<text> while dpkg works.
        const status = /^(dlstatus|pmstatus):([^:]*):([0-9.]+):(.*)$/.exec(m[2]);
        if (!status) { return undefined; }
        const downloading = status[1] === 'dlstatus';
        const percent = Math.min(100, Math.max(0, Number(status[3]))) / 100;
        const parts = APT_PARTS[phase];
        const [from, to] = downloading ? parts.download : parts.install ?? parts.download;
        this.fraction = Math.max(this.fraction, from + (to - from) * percent);
        const out: StepProgress = { fraction: this.fraction, etaSeconds: this.eta.update(this.fraction, now) };
        const label = APT_LABEL[phase][downloading ? 'download' : 'install'];
        const detail = status[4].trim();
        const total = this.sizes.get(phase);
        if (downloading && total) {
            const bytes = Math.round(total * percent);
            this.rate.add(now, bytes);
            out.bytesPerSecond = this.rate.rate();
            out.message = `${label}: ${mb(bytes)} of ${mb(total)}`;
        } else {
            out.message = detail ? `${label}: ${detail}` : label;
        }
        return out;
    }
}

/**
 * pebble-tool's "pebble sdk install": "Downloading..." (sdk-core) and "Downloading toolchain..." each followed by a
 * progress bar whose lines carry a percentage. With the sizes from the registry ("@@size sdk <core> <toolchain>")
 * this is a measured transfer; anything after it (the SDK's Python and npm packages) has no estimate.
 */
export class SdkDownloadProgress {
    protected sizes?: [number, number];
    protected part = -1;
    protected done = false;
    protected readonly rate = new RateMeter();

    setSizes(core: number, toolchain: number): void { if (core > 0 && toolchain > 0) { this.sizes = [core, toolchain]; } }

    /** Progress for a pebble-tool output line; `ended` once the downloads are over. */
    feed(line: string, now: number): StepProgress | { ended: true } | undefined {
        const text = line.trim();
        if (/^Downloading toolchain\.\.\./.test(text)) { this.part = 1; return undefined; }
        if (/^Downloading\.\.\./.test(text)) { this.part = 0; this.done = false; this.rate.reset(); return undefined; }
        if (this.part < 0 || this.done || !this.sizes) { return undefined; }
        const pct = /(\d{1,3})%/.exec(text);
        if (!pct) {
            // The toolchain's bar is over once something else is printed.
            if (this.part === 1 && text) { this.done = true; return { ended: true }; }
            return undefined;
        }
        const [core, toolchain] = this.sizes;
        const fraction = Math.min(100, Number(pct[1])) / 100;
        const bytes = Math.round(this.part === 0 ? core * fraction : core + toolchain * fraction);
        this.rate.add(now, bytes);
        return { bytes, total: core + toolchain, bytesPerSecond: this.rate.rate(), message: this.part === 0 ? 'Downloading the SDK' : 'Downloading the SDK\'s compiler and emulator' };
    }
}

/** Rows of the validator reported so far, out of how many it runs. */
export class RowProgress {
    protected seen = new Set<string>();
    protected readonly eta: EtaEstimator;
    protected readonly slow: Set<string>;
    /** The quick checks arrive together after a few seconds and count as one unit; each slow (functional) check counts as one. */
    constructor(slowIds: readonly string[], startedAt: number) { this.slow = new Set(slowIds); this.eta = new EtaEstimator(startedAt, 0.05, 5_000); }

    feed(id: string, status: string, now: number): StepProgress {
        if (status !== 'pending') { this.seen.add(this.slow.has(id) ? id : 'quick checks'); }
        const fraction = Math.min(0.99, this.seen.size / (this.slow.size + 1));
        return { fraction, etaSeconds: this.eta.update(fraction, now) };
    }
}

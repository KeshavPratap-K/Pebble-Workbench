import { Emitter } from '@theia/core/lib/common/event';
import { MessageService } from '@theia/core/lib/common/message-service';
import URI from '@theia/core/lib/common/uri';
import { BinaryBuffer } from '@theia/core/lib/common/buffer';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FinishedRecording, RECORDING_MAX_MS, RecordingSource, ScreenRecorder, formatElapsed, screenFileName } from '@pebble-workbench/core/lib/screen-recording';
import { formatBytes } from '@pebble-workbench/core/lib/setup-view';
import { SAVED } from './pebble-notifications.js';
import { SHOW_IN_FOLDER, ScreenshotActions } from '../common/screenshot-protocol.js';

/**
 * This window's recording of the emulator screen, saved as a GIF in the project's `screenshots` folder. It is
 * not part of the panel, so a panel that closes only ends the recording, and saving goes on.
 */
@injectable()
export class PebbleRecorder {
    @inject(FileService) protected readonly files!: FileService;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(ScreenshotActions) @optional() protected readonly screenshots?: ScreenshotActions;

    protected readonly onDidChangeEmitter = new Emitter<void>();
    /** Recording started, went on for another second, or ended. */
    readonly onDidChange = this.onDidChangeEmitter.event;
    /** Where the current recording belongs, also when another project or emulator is chosen meanwhile. */
    protected target = { project: '', platform: '' };
    protected saving: Promise<unknown> = Promise.resolve();

    protected readonly recorder = new ScreenRecorder({
        now: () => performance.now(),
        every: (ms, run) => { const timer = setInterval(run, ms); return () => clearInterval(timer); },
    }, recording => this.ended(recording));
    protected seconds: ReturnType<typeof setInterval> | undefined;

    get recording(): boolean { return this.recorder.elapsed !== undefined; }
    /** 0:07 while recording. */
    get elapsed(): string { return formatElapsed(this.recorder.elapsed ?? 0); }
    readonly limit = formatElapsed(RECORDING_MAX_MS);

    start(project: string, platform: string, source: RecordingSource): void {
        if (this.recording) { return; }
        if (!this.recorder.start(source)) { void this.messages.warn('The watch screen cannot be recorded: it is not shown yet.'); return; }
        this.target = { project, platform };
        this.seconds = setInterval(() => this.onDidChangeEmitter.fire(), 1000);
        this.onDidChangeEmitter.fire();
    }

    /** Ends the recording, if there is one; resolves when what was recorded is saved. */
    async stop(): Promise<void> {
        this.recorder.stop();
        await this.saving;
    }

    protected ended(recording: FinishedRecording): void {
        clearInterval(this.seconds);
        this.onDidChangeEmitter.fire();
        const { project, platform } = this.target;
        const root = new URI(project);
        this.saving = this.save(root, root.resolve('screenshots').resolve(screenFileName(platform, 'gif')), recording);
    }

    /** Resolves when the file is written or that failed; the notifications stay until they are answered. */
    protected async save(project: URI, file: URI, recording: FinishedRecording): Promise<void> {
        const { gif, ms, end } = recording;
        try {
            await this.files.writeFile(file, BinaryBuffer.wrap(gif));
        } catch (e) {
            void this.messages.error(`The recording was not saved: ${e instanceof Error ? e.message : e}`, 'Try again')
                .then(choice => { if (choice) { this.saving = this.save(project, file, recording); } });
            return;
        }
        const why = { user: '', length: `Recording stopped after ${this.limit}, the longest time. `, size: 'Recording stopped because the file got too large. ', lost: 'Recording stopped because the emulator display closed. ' }[end];
        void this.saved(`${why}Recording saved: ${project.relative(file)?.toString() ?? file.path.fsPath()} (${formatElapsed(ms)}, ${formatBytes(gif.length)})`, file);
    }

    protected async saved(message: string, file: URI): Promise<void> {
        const show = SHOW_IN_FOLDER;
        if (await this.messages.info(message, SAVED, ...this.screenshots ? [show] : []) !== show) { return; }
        await this.screenshots!.showInExplorer(file.path.fsPath()).catch(e => this.messages.error(`${show} failed: ${e instanceof Error ? e.message : e}`));
    }
}

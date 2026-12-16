import { injectable, interfaces } from '@theia/core/shared/inversify';
import { OutputChannel, OutputChannelManager, OutputChannelSeverity } from '@theia/output/lib/browser/output-channel';
import { OutputResource } from '@theia/output/lib/browser/output-resource';
import * as monaco from '@theia/monaco-editor-core';
import { LogKind, LogStream, StyledChunk, classifyLine } from '@pebble-workbench/core/lib/log-style';
import { OUTPUT_CHANNELS } from './pebble-model.js';

/** Channels with their own rules. 'Git' is written by the built-in vscode.git extension. */
const KINDS: Record<string, LogKind> = {
    [OUTPUT_CHANNELS.build]: 'build',
    [OUTPUT_CHANNELS.logs]: 'logs',
    [OUTPUT_CHANNELS.watch]: 'logs',
    'Git': 'git',
};

/**
 * Theia's channel with colouring on top: it still inserts the text, parses ANSI, applies the severity
 * and trims the history. We add decorations to the lines an append touched, and read no other lines.
 * Every channel gets the repair of escape sequences split between two chunks.
 */
class PebbleOutputChannel extends OutputChannel {
    protected stream: LogStream | undefined;
    /** Decorations of the last line while it has no line break yet. */
    protected openLine: string[] = [];

    protected get log(): LogStream {
        return this.stream ??= new LogStream(KINDS[this.name]);
    }

    override clear(): void {
        super.clear();
        void this.textModifyQueue.add(async () => {
            this.log.reset();
            this.openLine = [];
        });
    }

    protected override async doAppend({ content, severity, appendEol }: { content: string, severity: OutputChannelSeverity, appendEol?: boolean }): Promise<void> {
        const chunk = this.log.push(content);
        await super.doAppend({ content: chunk.text, severity, appendEol });
        const kind = this.log.kind;
        if (kind && severity === OutputChannelSeverity.Info && (content || appendEol)) {
            const model = (await this.resource.editorModelRef.promise).object.textEditorModel;
            this.decorate(model, kind, chunk, appendEol);
        }
    }

    protected decorate(model: monaco.editor.ITextModel, kind: LogKind, chunk: StyledChunk, appendEol: boolean | undefined): void {
        const lines = appendEol ? [...chunk.lines, { ansi: false }] : chunk.lines;
        const count = model.getLineCount();
        // The append is at the end and the history is trimmed at the start, so these are the last lines.
        const first = count - lines.length + 1;
        const done: monaco.editor.IModelDeltaDecoration[] = [];
        const open: monaco.editor.IModelDeltaDecoration[] = [];
        for (let index = Math.max(0, 1 - first); index < lines.length; index++) {
            const number = first + index;
            const { level, ansi } = lines[index];
            if (ansi) { continue; }
            const text = model.getLineContent(number);
            for (const span of classifyLine(kind, text, level)) {
                (number === count ? open : done).push({
                    range: new monaco.Range(number, span.start + 1, number, span.end + 1),
                    options: { inlineClassName: `pebble-log-${span.style}` },
                });
            }
        }
        // The first line of this append replaces what the open line got before.
        const stale = this.openLine;
        stale.forEach(id => this.decorationIds.delete(id));
        const added = model.deltaDecorations(stale, [...done, ...open]);
        added.forEach(id => this.decorationIds.add(id));
        this.openLine = added.slice(done.length);
    }
}

@injectable()
export class PebbleOutputChannelManager extends OutputChannelManager {
    protected override createChannel(resource: OutputResource): OutputChannel {
        return new PebbleOutputChannel(resource, this.preferences);
    }
}

export function bindPebbleOutput(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    bind(PebbleOutputChannelManager).toSelf().inSingletonScope();
    rebind(OutputChannelManager).toService(PebbleOutputChannelManager);
}

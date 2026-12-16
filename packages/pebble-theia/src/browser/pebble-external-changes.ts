/**
 * Files changed outside the IDE (AI tools, WSL, Git, other editors). Theia watches the workspace and
 * reloads clean editors itself; this closes three gaps of its FileResource and tells the user when a
 * file with unsaved changes was changed.
 */
import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution, OpenerService, open } from '@theia/core/lib/browser';
import { DiffUris } from '@theia/core/lib/browser/diff-uris';
import { Emitter } from '@theia/core/lib/common/event';
import { MessageService } from '@theia/core/lib/common/message-service';
import { isWindows } from '@theia/core/lib/common/os';
import { Resource, ResourceResolver } from '@theia/core/lib/common/resource';
import URI from '@theia/core/lib/common/uri';
import { FileResource, FileResourceResolver } from '@theia/filesystem/lib/browser/file-resource';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { MonacoWorkspace } from '@theia/monaco/lib/browser/monaco-workspace';

/** The members of FileResource that are protected there. */
interface FileResourceInternals {
    sync(): Promise<void>;
    isInSync(): Promise<boolean>;
    writingLock: { waitForUnlock(): Promise<void> };
}

@injectable()
export class PebbleFileResourceResolver extends FileResourceResolver {
    protected readonly changed = new Emitter<URI>();
    /** An open file differs on disk from what was last read or written here. */
    readonly onDidChangeOnDisk = this.changed.event;

    override async resolve(uri: URI): Promise<FileResource> {
        const resource = await super.resolve(uri);
        const internals = resource as unknown as FileResourceInternals;
        // Theia takes a file as unchanged unless its time is newer. A copy that keeps its time
        // (cp -p, restored backups, tar, rsync -t) is older, so compare time and size for equality.
        internals.isInSync = async () => {
            try {
                await internals.writingLock.waitForUnlock();
                const { etag } = await this.fileService.resolve(uri, { resolveMetadata: true });
                return resource.version?.etag === etag;
            } catch {
                return !resource.version;
            }
        };
        const listeners = [resource.onDidChangeContents(() => this.changed.fire(uri))];
        if (isWindows) {
            // Windows names ignore case, Theia's comparison does not: a file opened as "Main.c" that is
            // "main.c" on disk would never be reloaded.
            listeners.push(this.fileService.onDidFilesChange(event => {
                if (!event.contains(uri) && event.changes.some(change => change.resource.isEqual(uri, false))) { void internals.sync(); }
            }));
        }
        const dispose = resource.dispose.bind(resource);
        resource.dispose = () => { listeners.forEach(l => l.dispose()); dispose(); };
        return resource;
    }
}

/** A read-only view of what is on disk, the left side of Compare. */
const DISK_SCHEME = 'pebble-disk';

@injectable()
export class PebbleDiskResourceResolver implements ResourceResolver {
    @inject(FileService) protected readonly fileService!: FileService;

    resolve(uri: URI): Resource {
        if (uri.scheme !== DISK_SCHEME) { throw new Error(`not a ${DISK_SCHEME} resource: ${uri}`); }
        const file = uri.withScheme('file');
        const changed = new Emitter<void>();
        const watching = this.fileService.onDidFilesChange(event => { if (event.contains(file)) { changed.fire(); } });
        return {
            uri,
            readOnly: true,
            onDidChangeContents: changed.event,
            readContents: async () => (await this.fileService.read(file)).value,
            dispose: () => { watching.dispose(); changed.dispose(); },
        };
    }
}

@injectable()
export class PebbleExternalChanges implements FrontendApplicationContribution {
    @inject(PebbleFileResourceResolver) protected readonly files!: PebbleFileResourceResolver;
    @inject(FileService) protected readonly fileService!: FileService;
    @inject(MonacoWorkspace) protected readonly documents!: MonacoWorkspace;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(OpenerService) protected readonly opener!: OpenerService;

    /** Files whose notification is still open. */
    protected readonly asking = new Set<string>();

    onStart(): void {
        this.files.onDidChangeOnDisk(uri => this.onChange(uri));
    }

    /** A clean editor has reloaded by itself; unsaved changes are kept and the user chooses. */
    protected async onChange(uri: URI): Promise<void> {
        const key = uri.toString();
        const document = this.documents.getTextDocument(key);
        if (!document?.dirty || this.asking.has(key)) { return; }
        this.asking.add(key);
        try {
            const lines = (text: string) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
            // A deleted file is already marked on its tab.
            const disk = await this.fileService.read(uri).then(c => c.value, () => undefined);
            if (disk === undefined || lines(disk) === lines(document.getText())) { return; }
            const name = uri.path.base;
            const question = `${name} changed on disk. Your unsaved changes are kept.`;
            let choice = await this.messages.warn(question, 'Compare', 'Reload from Disk', 'Keep Mine');
            if (choice === 'Compare') {
                await open(this.opener, DiffUris.encode(uri.withScheme(DISK_SCHEME), uri, `${name}: on disk ↔ your changes`));
                choice = await this.messages.warn(question, 'Reload from Disk', 'Keep Mine');
            }
            if (choice === 'Reload from Disk') { await document.revert(); }
        } catch (e) {
            void this.messages.error(`Could not compare ${uri.path.base} with the file on disk: ${(e as Error).message}`);
        } finally {
            this.asking.delete(key);
        }
    }
}

export function bindPebbleExternalChanges(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    bind(PebbleFileResourceResolver).toSelf().inSingletonScope();
    rebind(FileResourceResolver).toService(PebbleFileResourceResolver);
    bind(PebbleDiskResourceResolver).toSelf().inSingletonScope();
    bind(ResourceResolver).toService(PebbleDiskResourceResolver);
    bind(PebbleExternalChanges).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(PebbleExternalChanges);
}

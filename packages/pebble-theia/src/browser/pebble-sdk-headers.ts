/**
 * Go to Definition into the Pebble SDK. clangd runs in WSL and names SDK files by their Linux path
 * (file:///home/<user>/.local/share/pebble-sdk/...), which Windows cannot open. They are read here
 * through \\wsl.localhost, read-only. The editor keeps clangd's own URI, so hover and navigation work
 * inside them too. (A clangd path mapping to the UNC path gives URIs that the client rejects.)
 * On a native runtime the path is the file itself; it is read directly, and read-only here too.
 */
import { inject, injectable, interfaces } from '@theia/core/shared/inversify';
import { Resource, ResourceResolver } from '@theia/core/lib/common/resource';
import URI from '@theia/core/lib/common/uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { PebbleWorkbenchService } from '../common/pebble-runtime-protocol.js';

/** A Linux path inside the SDK folder: no drive letter, no ".." segments. */
const SDK_FILE = /^\/(?![A-Za-z]:)(?!.*\/\.\.(\/|$))[^:]+\/\.local\/share\/pebble-sdk\//;
/** The same on a native runtime, where the folder can also be ~/.pebble-sdk or under XDG_DATA_HOME. */
const NATIVE_SDK_FILE = /^\/(?![A-Za-z]:)(?!.*\/\.\.(\/|$))[^:]+\/\.?pebble-sdk\/SDKs\//;

@injectable()
export class PebbleSdkHeaderResolver implements ResourceResolver {
    @inject(FileService) protected readonly fileService!: FileService;
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;

    async resolve(uri: URI): Promise<Resource> {
        const file = uri.path.toString();
        if (uri.scheme !== 'file' || uri.authority || !(SDK_FILE.test(file) || NATIVE_SDK_FILE.test(file))) { throw new Error(`not an SDK file: ${uri}`); }
        const { kind, distribution } = await this.service.runtimeSetup();
        if (kind !== 'native' && !SDK_FILE.test(file)) { throw new Error(`not an SDK file: ${uri}`); }
        const source = kind === 'native' ? uri : uri.withAuthority('wsl.localhost').withPath(`/${distribution}${file}`);
        // Fails for a missing file, so the editor reports it instead of showing an empty one.
        await this.fileService.resolve(source);
        return {
            uri,
            readOnly: true,
            readContents: async () => (await this.fileService.read(source)).value,
            dispose: () => { },
        };
    }
}

export function bindPebbleSdkHeaders(bind: interfaces.Bind): void {
    bind(PebbleSdkHeaderResolver).toSelf().inSingletonScope();
    bind(ResourceResolver).toService(PebbleSdkHeaderResolver);
}

import { inject, injectable, interfaces, postConstruct } from '@theia/core/shared/inversify';
import { Message } from '@theia/core/lib/browser';
import { JsonSchemaDataStore } from '@theia/core/lib/browser/json-schema-store';
import { IJSONSchema } from '@theia/core/lib/common/json-schema';
import URI from '@theia/core/lib/common/uri';
import { FileChangeType } from '@theia/filesystem/lib/common/files';
import { VSCodeFileSystemProvider } from '@theia/filesystem/lib/browser/vscode-file-service-contribution';
import { KeybindingItem, KeybindingWidget } from '@theia/keymaps/lib/browser/keybindings-widget';

/*
 * Work that Theia does at every start for something that is rarely opened, put off until it is needed.
 */

/**
 * The Keyboard Shortcuts editor. Theia creates it at startup, for its toolbar buttons, and it then lists and
 * renders every shortcut again whenever one is registered. This one does so only while it is in the window.
 */
@injectable()
export class PebbleKeybindingWidget extends KeybindingWidget {
    protected override getItems(): KeybindingItem[] {
        return this.isAttached ? super.getItems() : [];
    }

    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        this.items = this.getItems();
        if (this.hasSearch()) { this.doSearchKeybindings(); }
        this.update();
    }
}

/**
 * JSON schemas. Theia turns the schemas of all settings into text again each time an extension adds settings,
 * several times during startup. This one does so when the text is asked for (an open JSON file).
 */
@injectable()
export class PebbleJsonSchemaDataStore extends JsonSchemaDataStore {
    protected readonly pending = new Map<string, IJSONSchema>();

    override hasSchema(uri: URI): boolean { return this.pending.has(uri.toString()) || super.hasSchema(uri); }

    override getSchema(uri: URI): string | undefined {
        const key = uri.toString(), schema = this.pending.get(key);
        if (schema) {
            this._schemas.set(key, JSON.stringify(schema));
            this.pending.delete(key);
        }
        return super.getSchema(uri);
    }

    override setSchema(uri: URI, schema: IJSONSchema | string): void {
        if (typeof schema === 'string') {
            this.pending.delete(uri.toString());
            return super.setSchema(uri, schema);
        }
        this.pending.set(uri.toString(), schema);
        this.notifySchemaUpdate(uri);
    }

    override deleteSchema(uri: URI): void {
        if (this.pending.delete(uri.toString()) && !super.hasSchema(uri)) { return this.notifySchemaUpdate(uri); }
        super.deleteSchema(uri);
    }
}

/**
 * The schemas as files, for the JSON extension. Theia's never says that one changed, so an open settings.json kept
 * the settings it started with and reported those of extensions that came later as mistakes.
 */
@injectable()
export class PebbleSchemaFileSystemProvider extends VSCodeFileSystemProvider {
    @inject(JsonSchemaDataStore) protected readonly schemas!: JsonSchemaDataStore;

    @postConstruct()
    protected init(): void {
        this.schemas.onDidSchemaUpdate(resource => this.onDidChangeFileEmitter.fire([{ type: FileChangeType.UPDATED, resource }]));
    }
}

export function bindPebbleStartup(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    rebind(KeybindingWidget).to(PebbleKeybindingWidget);
    rebind(JsonSchemaDataStore).to(PebbleJsonSchemaDataStore).inSingletonScope();
    rebind(VSCodeFileSystemProvider).to(PebbleSchemaFileSystemProvider).inSingletonScope();
}

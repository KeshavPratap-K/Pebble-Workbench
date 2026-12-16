import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import URI from '@theia/core/lib/common/uri';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog/file-dialog-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { KIND_FLAGS, KNOWN_PLATFORMS, PROJECT_NAME_RE, ProjectFlag, TEMPLATE_PLATFORMS, alloySpaceProblem, newProjectArgs, samePlatforms } from '@pebble-workbench/core/lib/new-project';
import { Diagnostic, NewProjectOptions, PebbleWorkbenchService, Platform, ProjectKind } from '../common/pebble-runtime-protocol.js';
import { PLATFORM_SPECS } from '../common/platforms.js';
import { PebbleModel } from './pebble-model.js';

interface KindInfo { title: string; description: string; guide: string; note?: string }

const KINDS: Record<ProjectKind, KindInfo> = {
    c: {
        title: 'Watchapp or watchface (C)', description: 'An app or watchface written in C, with the Pebble SDK.',
        guide: 'https://developer.repebble.com/tutorials/watchface-tutorial/part1/',
    },
    alloy: {
        title: 'Alloy (JavaScript on the watch)', description: 'An app written in JavaScript that runs on the watch.',
        guide: 'https://developer.repebble.com/guides/alloy/',
    },
    package: {
        title: 'Package (library for npm)', description: 'C code, and optionally JavaScript, for other projects to use.',
        guide: 'https://developer.repebble.com/guides/pebble-packages/',
    },
    plugin: {
        title: 'Plugin (phone-side data and actions)', description: 'Runs in the Pebble mobile app and serves data and actions to watch apps.',
        guide: 'https://developer.repebble.com/guides/plugins/preview/',
        note: 'Needs the Pebble mobile app 2.0.0 or later. Plugins are a preview feature.',
    },
};
const ORDER: ProjectKind[] = ['c', 'alloy', 'package', 'plugin'];
const FLAG_LABELS: Record<ProjectFlag, string> = {
    simple: 'Minimal C file',
    javascript: 'PebbleKit JS (phone-side JavaScript)',
    worker: 'Background worker',
    ai: 'Add AI agent instructions',
};
const PACKAGE_JS_LABEL = 'Include a JavaScript folder';
const PARENT_KEY = 'pebble.newProject.parent';

/** Opens the New Pebble Project / Package / Plugin window; File > New and every other "New Project" lands here. */
@injectable()
export class PebbleNewProject {
    @inject(PebbleWorkbenchService) readonly service!: PebbleWorkbenchService;
    @inject(PebbleModel) readonly model!: PebbleModel;
    @inject(FileDialogService) readonly fileDialog!: FileDialogService;
    @inject(FileService) readonly fileService!: FileService;
    @inject(StorageService) readonly storage!: StorageService;
    @inject(EnvVariablesServer) readonly env!: EnvVariablesServer;
    @inject(WindowService) readonly windowService!: WindowService;

    /** The created folder's URI, or undefined when cancelled. */
    async open(kind: ProjectKind): Promise<string | undefined> {
        const stored = await this.storage.getData<string>(PARENT_KEY);
        const parent = stored ?? await this.env.getHomeDirUri();
        const dialog = new NewProjectDialog(this, kind, new URI(parent));
        await dialog.open();
        if (dialog.created) { await this.storage.setData(PARENT_KEY, dialog.parentFolder.toString()); }
        return dialog.openRequested ? dialog.created : undefined;
    }
}

/**
 * Chooses a kind on the left; name, parent folder, options and target platforms on the right; the exact command
 * below. Only allowlisted choices reach core, which builds the same argument array again and validates it.
 */
export class NewProjectDialog extends ReactDialog<void> {
    protected kind: ProjectKind;
    protected name = '';
    protected flags: Record<ProjectKind, Partial<Record<ProjectFlag, boolean>>> = { c: {}, alloy: {}, package: {}, plugin: {} };
    protected platforms: Record<ProjectKind, Platform[]> = {
        c: [...TEMPLATE_PLATFORMS.c], alloy: [...TEMPLATE_PLATFORMS.alloy], package: [...TEMPLATE_PLATFORMS.package], plugin: [],
    };
    protected exists = false;
    protected existsToken = 0;
    protected creating = false;
    protected diagnostics: Diagnostic[] = [];
    /** Set once created; a warning keeps the window open, with Open Project. */
    created: string | undefined;
    protected createdWithWarnings = false;
    /** The created project is to be opened: created without warnings, or Open Project. */
    openRequested = false;

    constructor(protected readonly host: PebbleNewProject, kind: ProjectKind, public parentFolder: URI) {
        super({ title: 'New Pebble Project' });
        this.kind = kind;
        this.addClass('pebble-setup');
        this.addClass('pebble-new-project');
        this.node.setAttribute('aria-label', 'New Pebble Project');
        this.node.dataset.kind = kind;
    }

    get value(): void { return undefined; }

    protected override onAfterAttach(msg: Parameters<ReactDialog<void>['onAfterAttach']>[0]): void {
        super.onAfterAttach(msg);
        this.update();
        requestAnimationFrame(() => this.node.querySelector<HTMLInputElement>('.pebble-new-project-name')?.focus());
    }

    /** Enter in a field does not close the window; the buttons act themselves. */
    protected override handleEnter(): boolean { return false; }

    override close(): void {
        if (this.creating) { return; }
        super.close();
    }

    protected get options(): NewProjectOptions {
        const options: NewProjectOptions = {};
        for (const [flag, on] of Object.entries(this.flags[this.kind]) as [ProjectFlag, boolean][]) {
            if (on && KIND_FLAGS[this.kind][flag]) { options[flag] = true; }
        }
        const chosen = this.platforms[this.kind];
        if (this.kind !== 'plugin' && !samePlatforms(chosen, TEMPLATE_PLATFORMS[this.kind])) {
            options.targetPlatforms = KNOWN_PLATFORMS.filter(p => chosen.includes(p));
        }
        return options;
    }

    protected get target(): URI { return this.parentFolder.resolve(this.name); }

    protected setKind(kind: ProjectKind): void {
        this.kind = kind;
        this.node.dataset.kind = kind;
        this.diagnostics = [];
        this.update();
    }

    protected setName(name: string): void {
        this.name = name;
        this.diagnostics = [];
        this.update();
        void this.checkExists();
    }

    protected async checkExists(): Promise<void> {
        const token = ++this.existsToken;
        const exists = PROJECT_NAME_RE.test(this.name) && await this.host.fileService.exists(this.target).catch(() => false);
        if (token === this.existsToken) { this.exists = exists; this.update(); }
    }

    protected async browse(): Promise<void> {
        const uri = await this.host.fileDialog.showOpenDialog({
            title: 'Choose the parent folder', openLabel: 'Choose', canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
        }, await this.host.fileService.resolve(this.parentFolder).catch(() => undefined));
        if (!uri) { return; }
        this.parentFolder = uri;
        this.update();
        void this.checkExists();
    }

    protected toggleFlag(flag: ProjectFlag): void {
        const flags = this.flags[this.kind];
        flags[flag] = !flags[flag];
        this.update();
    }

    protected togglePlatform(p: Platform): void {
        const list = this.platforms[this.kind];
        this.platforms[this.kind] = list.includes(p) ? list.filter(x => x !== p) : [...list, p];
        this.update();
    }

    protected async create(): Promise<void> {
        if (this.creating) { return; }
        this.creating = true;
        this.diagnostics = [];
        this.update();
        this.host.model.showOutput('build');
        try {
            const r = await this.host.service.createProject(this.parentFolder.toString(), this.name, this.kind, this.options);
            this.diagnostics = r.diagnostics;
            if (r.ok && r.projectUri) {
                this.created = r.projectUri;
                if (r.diagnostics.some(d => d.severity !== 'info')) { this.createdWithWarnings = true; } else { this.openRequested = true; this.creating = false; this.close(); return; }
            }
        } catch (e) {
            this.diagnostics = [{ severity: 'error', message: `The project was not created: ${(e as Error).message}` }];
        }
        this.creating = false;
        this.update();
    }

    protected openGuide(url: string): void { this.host.windowService.openNewWindow(url, { external: true }); }

    protected render(): React.ReactNode {
        const kind = this.kind;
        const info = KINDS[kind];
        const nameValid = PROJECT_NAME_RE.test(this.name);
        const plan = newProjectArgs(kind, this.name, this.options);
        const platforms = this.platforms[kind];
        const missingPlatform = kind !== 'plugin' && platforms.length === 0;
        // Checked on the parent too, so the warning shows before a name is typed.
        const spaceProblem = kind === 'alloy' ? alloySpaceProblem({ dir: nameValid ? this.target.path.fsPath() : this.parentFolder.path.fsPath(), projectType: 'moddable' }) : undefined;
        const canCreate = !this.creating && !this.created && nameValid && !this.exists && !missingPlatform && !spaceProblem && 'args' in plan;
        const flags = (Object.keys(FLAG_LABELS) as ProjectFlag[]).filter(f => f !== 'ai' && KIND_FLAGS[kind][f]);
        return <div className='pebble-setup-page pebble-new-project-page'>
            <div className='pebble-new-project-columns'>
                <div className='pebble-setup-options pebble-new-project-kinds' role='radiogroup' aria-label='What to create'>
                    {ORDER.map(k => <label key={k} className={`pebble-setup-option ${k === kind ? 'selected' : ''}`} data-kind={k}>
                        <input type='radio' name='pebble-new-project-kind' checked={k === kind} disabled={this.creating || !!this.created} onChange={() => this.setKind(k)} />
                        <span><b>{KINDS[k].title}</b>{KINDS[k].description}{' '}
                            <a href={KINDS[k].guide} className='pebble-link-button pebble-new-project-guide' onClick={e => { e.preventDefault(); this.openGuide(KINDS[k].guide); }}>Guide</a>
                        </span>
                    </label>)}
                </div>
                <div className='pebble-setup-body pebble-new-project-form'>
                    <label className='pebble-setup-field'>Name
                        <input className={`theia-input pebble-new-project-name ${this.name && !nameValid ? 'invalid' : ''}`} value={this.name} spellCheck={false}
                            placeholder='my-watchface' disabled={this.creating || !!this.created} onChange={e => this.setName(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter' && canCreate) { void this.create(); } }} />
                    </label>
                    {this.name && !nameValid && <div className='pebble-setup-problem'>Use a letter followed by letters, digits, &quot;-&quot; or &quot;_&quot; (at most 63 characters).</div>}
                    <div className='pebble-setup-field'>Parent folder
                        <div className='pebble-new-project-parent'>
                            <input className='theia-input' readOnly value={this.parentFolder.path.fsPath()} title={this.parentFolder.path.fsPath()} aria-label='Parent folder' />
                            <button className='theia-button secondary' disabled={this.creating || !!this.created} onClick={() => this.browse()}>Browse…</button>
                        </div>
                    </div>
                    {nameValid && <p className='pebble-muted pebble-small pebble-new-project-path' title={this.target.path.fsPath()}>Creates {this.target.path.fsPath()}</p>}
                    {this.exists && !this.created && <div className='pebble-diagnostic warning'>{this.target.path.fsPath()} already exists. Choose another name or parent folder.</div>}
                    {spaceProblem && !this.created && <div className='pebble-diagnostic warning pebble-new-project-space'>{spaceProblem.replace('Move the project to', 'Choose')}</div>}
                    {(flags.length > 0 || KIND_FLAGS[kind].ai) && <div className='pebble-new-project-section'>
                        <h2>Options</h2>
                        {flags.map(f => <label key={f} className='pebble-check'>
                            <input type='checkbox' data-flag={f} checked={!!this.flags[kind][f]} disabled={this.creating || !!this.created} onChange={() => this.toggleFlag(f)} />
                            {kind === 'package' && f === 'javascript' ? PACKAGE_JS_LABEL : FLAG_LABELS[f]}
                        </label>)}
                        {KIND_FLAGS[kind].ai && <label className='pebble-check' title='Adds AGENTS.md, CLAUDE.md and .cursor/rules for AI coding assistants.'>
                            <input type='checkbox' data-flag='ai' checked={!!this.flags[kind].ai} disabled={this.creating || !!this.created} onChange={() => this.toggleFlag('ai')} />
                            {FLAG_LABELS.ai}
                        </label>}
                    </div>}
                    {info.note && <div className='pebble-diagnostic info'>{info.note}</div>}
                    {kind !== 'plugin' && <div className='pebble-new-project-section'>
                        <h2>Target platforms</h2>
                        <div className='pebble-new-project-platforms' role='group' aria-label='Target platforms'>
                            {KNOWN_PLATFORMS.map(p => <label key={p} className='pebble-check' title={PLATFORM_SPECS[p].model}>
                                <input type='checkbox' data-platform={p} checked={platforms.includes(p)} disabled={this.creating || !!this.created} onChange={() => this.togglePlatform(p)} />
                                {p}
                            </label>)}
                        </div>
                        {missingPlatform && <div className='pebble-setup-problem pebble-new-project-platform-problem'>Choose at least one platform.</div>}
                    </div>}
                    <div className='pebble-new-project-section'>
                        <h2>Command</h2>
                        <div className='pebble-setup-command pebble-new-project-command'>
                            <code>{'args' in plan ? `pebble ${plan.args.join(' ')}` : nameValid ? plan.error : 'Enter a name to see the command.'}</code>
                        </div>
                        {'args' in plan && plan.args.length > 0 && this.options.targetPlatforms &&
                            <p className='pebble-muted pebble-small'>Then targetPlatforms in package.json is set to {this.options.targetPlatforms.join(', ')}.</p>}
                    </div>
                    {this.diagnostics.map((d, i) => <div key={i} className={`pebble-diagnostic ${d.severity}`} role='alert'>
                        {d.message}{d.action && <span className='pebble-action'>{d.action}</span>}
                    </div>)}
                </div>
            </div>
            <div className='pebble-setup-footer'>
                {this.creating && <div className='pebble-status' aria-live='polite'><span className='pebble-dot busy' />Creating… (see the Pebble Build output)</div>}
                <span className='pebble-grow' />
                <button className='theia-button secondary' disabled={this.creating} onClick={() => this.close()}>{this.created ? 'Close' : 'Cancel'}</button>
                {this.createdWithWarnings
                    ? <button className='theia-button' onClick={() => { this.openRequested = true; this.close(); }}>Open Project</button>
                    : <button className='theia-button pebble-new-project-create' disabled={!canCreate} onClick={() => this.create()}>Create</button>}
            </div>
        </div>;
    }
}

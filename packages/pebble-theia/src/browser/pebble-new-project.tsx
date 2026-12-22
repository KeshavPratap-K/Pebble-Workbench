import { inject, injectable } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { ReactDialog } from '@theia/core/lib/browser/dialogs/react-dialog';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import URI from '@theia/core/lib/common/uri';
import { FileDialogService } from '@theia/filesystem/lib/browser/file-dialog/file-dialog-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { KIND_FLAGS, KNOWN_PLATFORMS, PROJECT_NAME_RE, ProjectFlag, TEMPLATE_PLATFORMS, alloySpaceProblem, newProjectArgs, platformSummary, samePlatforms } from '@pebble-workbench/core/lib/new-project';
import { Diagnostic, NewProjectOptions, PebbleWorkbenchService, Platform, ProjectKind } from '../common/pebble-runtime-protocol.js';
import { PLATFORM_SPECS } from '../common/platforms.js';
import { PebbleModel } from './pebble-model.js';

interface KindInfo { title: string; description: string; icon: string; guide: string; heading: string; example: string; note?: string }

const KINDS: Record<ProjectKind, KindInfo> = {
    c: {
        title: 'Watchapp or watchface', description: 'Written in C, with the Pebble SDK.', icon: 'watch',
        guide: 'https://developer.repebble.com/tutorials/watchface-tutorial/part1/',
        heading: 'Name your watchapp or watchface', example: 'my-watchface',
    },
    alloy: {
        title: 'Alloy', description: 'An app written in JavaScript that runs on the watch.', icon: 'symbol-method',
        guide: 'https://developer.repebble.com/guides/alloy/',
        heading: 'Name your Alloy app', example: 'my-app',
    },
    package: {
        title: 'Package', description: 'A library for npm: C code, and optionally JavaScript, for other projects to use.', icon: 'package',
        guide: 'https://developer.repebble.com/guides/pebble-packages/',
        heading: 'Name your package', example: 'my-package',
    },
    plugin: {
        title: 'Plugin', description: 'Runs in the Pebble mobile app and serves data and actions to watch apps.', icon: 'plug',
        guide: 'https://developer.repebble.com/guides/plugins/preview/',
        heading: 'Name your plugin', example: 'my-plugin',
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
/** Folded under More options; the other options are always visible. */
const RARE_FLAGS: readonly ProjectFlag[] = ['simple', 'worker'];
const PACKAGE_JS_LABEL = 'Include a JavaScript folder';
const PARENT_KEY = 'pebble.newProject.parent';
/** A double click on Next must not press Create, which takes its place. */
const DOUBLE_CLICK_MS = 500;

type Step = 'kind' | 'details';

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

    /** Starts by asking for the kind unless it is given. The created folder's URI, or undefined when cancelled. */
    async open(kind?: ProjectKind): Promise<string | undefined> {
        const stored = await this.storage.getData<string>(PARENT_KEY);
        const parent = stored ?? await this.env.getHomeDirUri();
        const dialog = new NewProjectDialog(this, kind, new URI(parent));
        await dialog.open();
        if (dialog.created) { await this.storage.setData(PARENT_KEY, dialog.parentFolder.toString()); }
        return dialog.openRequested ? dialog.created : undefined;
    }
}

/** Runs after every commit, when the elements of the current step exist. */
function AfterRender({ run }: { run: () => void }): null {
    React.useEffect(run);
    return null;
}

/**
 * Two steps: what to make, then its name, folder and options; the exact command is folded away. Going back keeps
 * everything. Only allowlisted choices reach core, which builds the same argument array again and validates it.
 */
export class NewProjectDialog extends ReactDialog<void> {
    protected step: Step;
    protected steppedAt = 0;
    protected kind: ProjectKind;
    protected name = '';
    protected flags: Record<ProjectKind, Partial<Record<ProjectFlag, boolean>>> = { c: {}, alloy: {}, package: {}, plugin: {} };
    protected platforms: Record<ProjectKind, Platform[]> = {
        c: [...TEMPLATE_PLATFORMS.c], alloy: [...TEMPLATE_PLATFORMS.alloy], package: [...TEMPLATE_PLATFORMS.package], plugin: [],
    };
    protected moreOpen = false;
    protected commandOpen = false;
    protected exists = false;
    protected existsToken = 0;
    protected creating = false;
    protected diagnostics: Diagnostic[] = [];
    /** Set once created; a warning keeps the window open, with Open Project. */
    created: string | undefined;
    protected createdWithWarnings = false;
    /** The created project is to be opened: created without warnings, or Open Project. */
    openRequested = false;

    protected readonly backButton: HTMLButtonElement;
    /** Gets the focus once it is rendered and enabled. */
    protected focusNext: (() => HTMLElement | null | undefined) | undefined;

    constructor(protected readonly host: PebbleNewProject, kind: ProjectKind | undefined, public parentFolder: URI) {
        super({ title: 'New Pebble Project' });
        this.kind = kind ?? 'c';
        this.step = kind ? 'details' : 'kind';
        this.node.dataset.kind = this.kind;
        this.addClass('pebble-dialog');
        this.addClass('pebble-new-project');
        const block = this.contentNode.parentElement!;
        block.setAttribute('role', 'dialog');
        block.setAttribute('aria-modal', 'true');
        block.setAttribute('aria-label', 'New Pebble Project');
        this.controlPanel.classList.add('pebble-footer');
        this.backButton = this.appendButton('Back', false);
        this.backButton.classList.add('pebble-new-project-back');
        this.backButton.addEventListener('click', () => this.setStep('kind'));
        this.appendCloseButton('Cancel');
        this.appendAcceptButton('Next');
        this.focusStep();
    }

    get value(): void { return undefined; }

    protected override onAfterAttach(msg: Parameters<ReactDialog<void>['onAfterAttach']>[0]): void {
        super.onAfterAttach(msg);
        this.update();
    }

    /** The step's first field has the focus, not the button. */
    protected override onActivateRequest(): void { this.focusStep(); this.update(); }

    protected override onUpdateRequest(msg: Parameters<ReactDialog<void>['onUpdateRequest']>[0]): void {
        this.updateFooter();
        super.onUpdateRequest(msg);
    }

    protected focusStep(): void {
        this.focusNext = () => this.node.querySelector<HTMLElement>(this.step === 'kind' ? '.pebble-new-project-kinds input:checked' : '.pebble-new-project-name');
    }

    protected readonly afterRender = (): void => {
        const element = this.focusNext?.();
        if (!element || element.matches(':disabled')) { return; }
        this.focusNext = undefined;
        element.focus();
    };

    protected updateFooter(): void {
        const details = this.step === 'details';
        this.backButton.hidden = !details || !!this.created;
        this.backButton.disabled = this.creating;
        this.closeButton!.textContent = this.created ? 'Close' : 'Cancel';
        this.closeButton!.disabled = this.creating;
        this.acceptButton!.textContent = !details ? 'Next' : this.createdWithWarnings ? 'Open Project' : 'Create';
        this.acceptButton!.disabled = !this.canAccept;
    }

    /** Theia enables the main button from this on every update. */
    protected override isValid(): boolean { return this.canAccept; }

    /** Next, Create or Open Project, whichever the main button is. */
    protected override async accept(): Promise<void> {
        if (!this.canAccept || Date.now() - this.steppedAt < DOUBLE_CLICK_MS) { return; }
        if (this.step === 'kind') { this.setStep('details'); return; }
        if (this.createdWithWarnings) { this.openRequested = true; this.close(); return; }
        await this.create();
    }

    /** Enter on a button, a link or a disclosure presses that; anywhere else it goes on. A held key does not run through both steps. */
    protected override handleEnter(event: KeyboardEvent): boolean | void {
        if (event.target instanceof Element && event.target.closest('button, a, summary')) { return false; }
        if (!event.repeat) { void this.accept(); }
    }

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

    protected get nameValid(): boolean { return PROJECT_NAME_RE.test(this.name); }

    protected get missingPlatform(): boolean { return this.kind !== 'plugin' && this.platforms[this.kind].length === 0; }

    /** Checked on the parent too, so the warning shows before a name is typed. */
    protected get spaceProblem(): string | undefined {
        return this.kind === 'alloy' ? alloySpaceProblem({ dir: (this.nameValid ? this.target : this.parentFolder).path.fsPath(), projectType: 'moddable' }) : undefined;
    }

    protected get canAccept(): boolean {
        if (this.creating) { return false; }
        if (this.step === 'kind' || this.createdWithWarnings) { return true; }
        return !this.created && this.nameValid && !this.exists && !this.missingPlatform && !this.spaceProblem && 'args' in newProjectArgs(this.kind, this.name, this.options);
    }

    protected get target(): URI { return this.parentFolder.resolve(this.name); }

    protected setStep(step: Step): void {
        if (this.creating || this.created) { return; }
        this.step = step;
        this.steppedAt = Date.now();
        this.diagnostics = [];
        this.focusStep();
        this.update();
    }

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
        const exists = this.nameValid && await this.host.fileService.exists(this.target).catch(() => false);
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
        const focused = this.node.ownerDocument.activeElement as HTMLElement | null;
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
        // The fields and buttons were disabled, so the focus was lost.
        this.focusNext = () => this.created ? this.acceptButton : focused && this.node.contains(focused) ? focused : this.acceptButton;
        this.update();
    }

    protected openGuide(url: string): void { this.host.windowService.openNewWindow(url, { external: true }); }

    protected render(): React.ReactNode {
        return <>
            {/* A new element for each step, so that the second one starts scrolled to its top. */}
            <div key={this.step} className='pebble-new-project-body'>{this.step === 'kind' ? this.renderKinds() : this.renderDetails()}</div>
            {(this.creating || this.diagnostics.length > 0) && <div className='pebble-new-project-result'>
                {this.creating && <div className='pebble-status' role='status'><span className='pebble-dot busy' />Creating… (see the Pebble Build output)</div>}
                {this.diagnostics.map((d, i) => <div key={i} className={`pebble-diagnostic ${d.severity}`} role='alert'>
                    {d.message}{d.action && <span className='pebble-action'>{d.action}</span>}
                </div>)}
            </div>}
            <AfterRender run={this.afterRender} />
        </>;
    }

    protected renderHeading(step: number, text: string): React.ReactNode {
        return <div className='pebble-new-project-heading'>
            <span className='pebble-muted pebble-small'>Step {step} of 2</span>
            <h2 id='pebble-new-project-heading'>{text}</h2>
        </div>;
    }

    protected renderKinds(): React.ReactNode {
        return <>
            {this.renderHeading(1, 'What do you want to make?')}
            <div className='pebble-new-project-kinds' role='radiogroup' aria-labelledby='pebble-new-project-heading'>
                {ORDER.map(k => {
                    const { title, description, icon, guide } = KINDS[k];
                    return <div key={k} className={`pebble-new-project-kind ${k === this.kind ? 'selected' : ''}`} data-kind={k}>
                        <label>
                            <input type='radio' name='pebble-new-project-kind' aria-label={title} aria-describedby={`pebble-new-project-${k}`} checked={k === this.kind} onChange={() => this.setKind(k)} />
                            <span className={`codicon codicon-${icon}`} aria-hidden='true' />
                            <span className='pebble-list-text'><b>{title}</b><span id={`pebble-new-project-${k}`} className='pebble-muted pebble-small'>{description}</span></span>
                        </label>
                        <a href={guide} className='pebble-link-button pebble-new-project-guide' aria-label={`Guide: ${title}`} title={guide}
                            onClick={e => { e.preventDefault(); this.openGuide(guide); }}>Guide</a>
                    </div>;
                })}
            </div>
        </>;
    }

    protected renderFlag(flag: ProjectFlag): React.ReactNode {
        return <label key={flag} className='pebble-check' title={flag === 'ai' ? 'Adds AGENTS.md, CLAUDE.md and .cursor/rules for AI coding assistants.' : undefined}>
            <input type='checkbox' data-flag={flag} checked={!!this.flags[this.kind][flag]} disabled={this.creating || !!this.created} onChange={() => this.toggleFlag(flag)} />
            {this.kind === 'package' && flag === 'javascript' ? PACKAGE_JS_LABEL : FLAG_LABELS[flag]}
        </label>;
    }

    protected renderDetails(): React.ReactNode {
        const { kind, nameValid, missingPlatform, spaceProblem } = this;
        const info = KINDS[kind];
        const locked = this.creating || !!this.created;
        const plan = newProjectArgs(kind, this.name, this.options);
        const platforms = this.platforms[kind];
        const nameProblem = !!this.name && !nameValid;
        const flags = (Object.keys(FLAG_LABELS) as ProjectFlag[]).filter(f => KIND_FLAGS[kind][f]);
        const common = flags.filter(f => !RARE_FLAGS.includes(f)), rare = flags.filter(f => RARE_FLAGS.includes(f));
        // What is folded away and differs from a plain project is still named.
        const more = [...kind === 'plugin' ? [] : [platformSummary(platforms)], ...rare.filter(f => this.flags[kind][f]).map(f => FLAG_LABELS[f])];
        const parent = this.parentFolder.path.fsPath();
        const target = this.target.path.fsPath();
        return <>
            {this.renderHeading(2, info.heading)}
            <div className='pebble-new-project-field'>
                <label htmlFor='pebble-new-project-name'>Name</label>
                <input id='pebble-new-project-name' className={`theia-input pebble-new-project-name ${nameProblem ? 'invalid' : ''}`} value={this.name} spellCheck={false} autoComplete='off'
                    placeholder={info.example} disabled={locked} aria-invalid={nameProblem} aria-describedby={nameProblem ? 'pebble-new-project-name-problem' : 'pebble-new-project-path'}
                    onChange={e => this.setName(e.target.value)} />
                {nameProblem && <div id='pebble-new-project-name-problem' className='pebble-new-project-problem' role='alert'>Use a letter followed by letters, digits, &quot;-&quot; or &quot;_&quot; (at most 63 characters).</div>}
                <div className='pebble-new-project-folder'>
                    <span id='pebble-new-project-path' className='pebble-muted pebble-new-project-path'>{nameValid ? this.created ? 'Created ' : 'Creates ' : 'In '}<span>{nameValid ? target : parent}</span></span>
                    <button className='pebble-link-button pebble-new-project-change' title='Choose the parent folder' disabled={locked} onClick={() => this.browse()}>Change folder</button>
                </div>
            </div>
            {this.exists && !this.created && <div className='pebble-diagnostic warning' role='alert'>{target} already exists. Choose another name or parent folder.</div>}
            {spaceProblem && !this.created && <div className='pebble-diagnostic warning pebble-new-project-space' role='alert'>{spaceProblem.replace('Move the project to', 'Choose')}</div>}
            {info.note && <div className='pebble-diagnostic info'>{info.note}</div>}
            {common.length > 0 && <div className='pebble-new-project-options' role='group' aria-label='Options'>{common.map(f => this.renderFlag(f))}</div>}
            {more.length > 0 && <details className='pebble-disclosure pebble-new-project-more' open={this.moreOpen} onToggle={e => { this.moreOpen = e.currentTarget.open; this.update(); }}>
                <summary>{rare.length ? 'More options' : 'Target platforms'} · {more.join(', ')}</summary>
                <div className='pebble-new-project-options'>
                    {rare.map(f => this.renderFlag(f))}
                    <div role='group' aria-label='Target platforms'>
                        {rare.length > 0 && <div className='pebble-muted pebble-small'>Target platforms</div>}
                        <div className='pebble-new-project-platforms'>
                            {KNOWN_PLATFORMS.map(p => <label key={p} className='pebble-check' title={PLATFORM_SPECS[p].model}>
                                <input type='checkbox' data-platform={p} checked={platforms.includes(p)} disabled={locked} onChange={() => this.togglePlatform(p)} />
                                {p}
                            </label>)}
                        </div>
                    </div>
                </div>
            </details>}
            {missingPlatform && <div className='pebble-new-project-problem pebble-new-project-platform-problem' role='alert'>Choose at least one platform.</div>}
            <details className='pebble-disclosure pebble-new-project-command' open={this.commandOpen} onToggle={e => { this.commandOpen = e.currentTarget.open; this.update(); }}>
                <summary>Command</summary>
                <div>
                    <code>{'args' in plan ? `pebble ${plan.args.join(' ')}` : nameValid ? plan.error : 'Enter a name to see the command.'}</code>
                    {'args' in plan && plan.args.length > 0 && this.options.targetPlatforms &&
                        <p className='pebble-muted pebble-small'>Then targetPlatforms in package.json is set to {this.options.targetPlatforms.join(', ')}.</p>}
                </div>
            </details>
        </>;
    }
}

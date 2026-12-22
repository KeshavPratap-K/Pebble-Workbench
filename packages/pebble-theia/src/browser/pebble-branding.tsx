import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { ReactWidget } from '@theia/core/lib/browser';
import { ABOUT_EXTENSIONS_CLASS, AboutDialog, AboutDialogProps } from '@theia/core/lib/browser/about-dialog';
import { ClipboardService } from '@theia/core/lib/browser/clipboard-service';
import { CommandService } from '@theia/core/lib/common/command';
import URI from '@theia/core/lib/common/uri';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { DEFAULT_SUPPORTED_API_VERSION, DEFAULT_SUPPORTED_MONACO_VERSION } from '@theia/application-package/lib/api';
import { updateSummary } from '@pebble-workbench/core/lib/app-update';
import { LicensesFile, UpdateStatusSource } from '../common/update-protocol.js';
import { EnvironmentLine, PebbleEnvironment } from './pebble-environment.js';
import { PebbleModel } from './pebble-model.js';

/** Welcome page in the main area while no folder is open: the recent projects, the ways to start and the environment in one line. */
@injectable()
export class PebbleWelcomeWidget extends ReactWidget {
    static readonly ID = 'pebble-welcome';
    static readonly LABEL = 'Welcome';

    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(WorkspaceService) protected readonly workspace!: WorkspaceService;
    @inject(PebbleEnvironment) protected readonly environment!: PebbleEnvironment;
    /** Undefined until they were read. */
    protected recent: string[] | undefined;

    @postConstruct()
    protected init(): void {
        this.id = PebbleWelcomeWidget.ID;
        this.title.label = PebbleWelcomeWidget.LABEL;
        this.title.caption = 'Pebble Workbench: Welcome';
        this.title.closable = true;
        this.title.iconClass = 'codicon codicon-home';
        this.addClass('pebble-welcome-widget');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        void this.workspace.recentWorkspaces().catch(() => []).then(r => { this.recent = r.slice(0, 5); this.update(); });
        this.update();
    }

    protected render(): React.ReactNode {
        const command = (id: string, label: string, className: string) =>
            <button className={className} data-command={id} onClick={() => this.commands.executeCommand(id)}>{label}</button>;
        return <div className='pebble-welcome'>
            <div className='pebble-welcome-inner pebble-panel'>
                <div className='pebble-welcome-head'>
                    <div className='pebble-logo' role='img' aria-label='Pebble Workbench' />
                    <h1>Projects</h1>
                    {command('workspace:openFolder', 'Open Folder', 'theia-button secondary')}
                    {command('pebble.newProject', 'New Project', 'theia-button main')}
                </div>
                {this.recent && (this.recent.length ? <ul className='pebble-list pebble-recent' aria-label='Recent projects'>{this.recent.map(r => {
                    const uri = new URI(r);
                    return <li key={r} className='pebble-list-row'>
                        <button title={uri.path.fsPath()} onClick={() => this.workspace.open(uri, { preserveWindow: true })}>
                            <span className='codicon codicon-folder' aria-hidden='true' />
                            <span className='pebble-list-text'>{uri.path.base}<span className='pebble-muted pebble-small'>{uri.path.dir.fsPath()}</span></span>
                            <span className='codicon codicon-chevron-right' aria-hidden='true' />
                        </button>
                    </li>;
                })}</ul> : <div className='pebble-card'><div className='pebble-summary'>
                    <span className='pebble-summary-icon codicon codicon-folder' aria-hidden='true' />
                    <div className='pebble-summary-text'><h2>No recent projects</h2><p>Create a project or open a folder that has one. The last five are listed here.</p></div>
                </div></div>)}
                <div className='pebble-welcome-more'>
                    {command('pebble.newPackage', 'New Package…', 'pebble-link-button')}
                    {command('pebble.newPlugin', 'New Plugin…', 'pebble-link-button')}
                    {command('workspace:openRecent', 'Open Recent…', 'pebble-link-button')}
                </div>
                <EnvironmentLine environment={this.environment} />
            </div>
        </div>;
    }
}

const REPOSITORY = 'https://github.com/KeshavPratap-K/Pebble-Workbench';
const COMPATIBILITY = 'https://eclipse-theia.github.io/vscode-theia-comparator/status.html';

/** About dialog: logo, version and update state; the framework's versions and Theia's extension list are folded. */
@injectable()
export class PebbleAboutDialog extends AboutDialog {
    @inject(UpdateStatusSource) @optional() protected readonly updates: UpdateStatusSource | undefined;
    @inject(LicensesFile) @optional() protected readonly licenses: LicensesFile | undefined;
    @inject(ClipboardService) protected readonly clipboard!: ClipboardService;
    /** What a footer button has to say: why the license file did not open, or that the details were copied. */
    protected message: string | undefined;
    /** Counts the openings: the one dialog instance starts with everything folded each time. */
    protected opened = 0;

    constructor(@inject(AboutDialogProps) props: AboutDialogProps) {
        super(props);
        this.titleNode.textContent = 'About Pebble Workbench';
        this.addClass('pebble-dialog');
        this.addClass('pebble-about-dialog');
        const block = this.contentNode.parentElement!;
        block.setAttribute('role', 'dialog');
        block.setAttribute('aria-modal', 'true');
        block.setAttribute('aria-label', 'About Pebble Workbench');
        this.controlPanel.classList.add('pebble-footer');
        const links = document.createElement('span');
        links.className = 'pebble-about-links';
        links.append(
            this.footerButton('Licenses', 'pebble-link-button', 'Opens the licenses of the software in Pebble Workbench', () => this.openLicenses()),
            this.footerButton('GitHub', 'pebble-link-button', REPOSITORY, () => this.doOpenExternalLink(REPOSITORY)),
        );
        const copy = this.footerButton('Copy details', 'theia-button secondary', 'Copies the versions', () => this.copyDetails());
        this.controlPanel.prepend(links, copy);
        this.acceptButton!.textContent = 'Close';
    }

    protected footerButton(label: string, className: string, title: string, onClick: () => void): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = className;
        button.textContent = label;
        button.title = title;
        button.addEventListener('click', onClick);
        return button;
    }

    protected override onAfterAttach(msg: Parameters<AboutDialog['onAfterAttach']>[0]): void {
        this.message = undefined;
        this.opened++;
        super.onAfterAttach(msg);
        if (this.updates) { this.toDisposeOnDetach.push(this.updates.onDidChange(() => this.update())); }
    }

    /** Enter on a button, a link or a heading that unfolds presses that; anywhere else it closes. */
    protected override handleEnter(event: KeyboardEvent): boolean | void {
        return event.target instanceof Element && event.target.closest('button, summary') ? false : super.handleEnter(event);
    }

    protected say(message: string | undefined): void {
        this.message = message;
        this.update();
    }

    protected async openLicenses(): Promise<void> {
        try {
            this.say(await this.licenses?.open());
        } catch (e) {
            this.say(`The license file could not be opened. ${(e as Error).message}`);
        }
    }

    protected async copyDetails(): Promise<void> {
        const text = [['Pebble Workbench', this.applicationInfo?.version ?? 'unknown'], ...this.versions()].map(v => v.join(' ')).join('\n');
        try {
            await this.clipboard.writeText(text);
            this.say('The versions were copied.');
        } catch (e) {
            this.say(`The versions could not be copied. ${(e as Error).message}`);
        }
    }

    protected versions(): [name: string, version: string][] {
        const theia = this.extensionsInfos.find(e => e.name === '@theia/core')?.version;
        const electron = /\bElectron\/([\w.-]+)/.exec(navigator.userAgent)?.[1];
        return [
            ...(electron ? [['Electron', electron] as [string, string]] : []),
            ...(theia ? [['Eclipse Theia', theia] as [string, string]] : []),
            ['VS Code API', DEFAULT_SUPPORTED_API_VERSION],
            ['Monaco Editor', DEFAULT_SUPPORTED_MONACO_VERSION],
        ];
    }

    /** The update channel, the mode when it is not the default, and the last check; nothing in a build without updates. */
    protected updateFacts(): [name: string, value: string][] {
        const s = this.updates?.status;
        if (!s || s.state === 'disabled') { return []; }
        const when = s.lastCheck ? new Date(s.lastCheck).toLocaleString() : undefined;
        return [
            ['Update channel', s.channel === 'alpha' ? 'alpha (releases and pre-releases)' : 'stable (releases only)'],
            ...(s.mode === 'default' ? [] : [['Updates', s.mode === 'none' ? 'off' : 'only when you check'] as [string, string]]),
            ['Last check', !when ? 'not yet' : `${when}${s.lastResult === 'failed' ? ' (failed)' : ''}`],
        ];
    }

    protected override render(): React.ReactNode {
        const state = updateSummary(this.updates?.status);
        const extensions = [...this.extensionsInfos].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
        return <React.Fragment key={this.opened}>
            <div className='pebble-about'>
                <div className='pebble-logo' role='img' aria-label='Pebble Workbench logo' />
                <h2>Pebble Workbench</h2>
                {this.applicationInfo && <div className='pebble-about-version'>{this.applicationInfo.version}</div>}
                {state && <div className='pebble-about-updates pebble-muted' role='status'><span className={`pebble-dot ${state.tone}`} aria-hidden='true' />{state.text}</div>}
            </div>
            <details className='pebble-disclosure'>
                <summary>Details</summary>
                <dl className='pebble-facts'>{[...this.versions(), ...this.updateFacts()].map(([name, value]) => <React.Fragment key={name}>
                    <dt>{name}</dt>
                    <dd>{value}{name === 'VS Code API' && <> <button className='pebble-link-button' title={COMPATIBILITY} onClick={() => this.doOpenExternalLink(COMPATIBILITY)}>Compatibility</button></>}</dd>
                </React.Fragment>)}</dl>
            </details>
            <details className='pebble-disclosure'>
                <summary>Built-in extensions</summary>
                <ul className={ABOUT_EXTENSIONS_CLASS} tabIndex={0} aria-label='Built-in extensions'>{extensions.map(e => <li key={e.name}>{e.name} {e.version}</li>)}</ul>
            </details>
            <div className='pebble-about-message' role='status' ref={e => { if (this.message) { e?.scrollIntoView({ block: 'nearest' }); } }}>{this.message}</div>
        </React.Fragment>;
    }
}

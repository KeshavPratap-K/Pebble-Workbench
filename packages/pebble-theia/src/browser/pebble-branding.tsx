import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { UpdateStatusSource } from '../common/update-protocol.js';
import * as React from '@theia/core/shared/react';
import { ReactWidget } from '@theia/core/lib/browser';
import { AboutDialog } from '@theia/core/lib/browser/about-dialog';
import { CommandService } from '@theia/core/lib/common/command';
import URI from '@theia/core/lib/common/uri';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { EnvironmentView, PebbleEnvironment } from './pebble-environment.js';
import { PebbleModel } from './pebble-model.js';

/** Welcome page in the main area while no folder is open. */
@injectable()
export class PebbleWelcomeWidget extends ReactWidget {
    static readonly ID = 'pebble-welcome';
    static readonly LABEL = 'Welcome';

    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(WorkspaceService) protected readonly workspace!: WorkspaceService;
    @inject(PebbleEnvironment) protected readonly environment!: PebbleEnvironment;
    protected recent: string[] = [];

    @postConstruct()
    protected init(): void {
        this.id = PebbleWelcomeWidget.ID;
        this.title.label = PebbleWelcomeWidget.LABEL;
        this.title.caption = 'Pebble Workbench: Welcome';
        this.title.closable = true;
        this.title.iconClass = 'codicon codicon-home';
        this.addClass('pebble-welcome-widget');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.workspace.recentWorkspaces().then(r => { this.recent = r.slice(0, 5); this.update(); }).catch(() => undefined);
        this.update();
    }

    protected render(): React.ReactNode {
        const run = (id: string) => () => this.commands.executeCommand(id);
        return <div className='pebble-welcome'>
            <div className='pebble-welcome-inner pebble-panel'>
                <div className='pebble-welcome-brand'>
                    <div className='pebble-logo' role='img' aria-label='Pebble Workbench logo' />
                    <div><h1>Pebble Workbench</h1><p>Pebble watch development IDE</p></div>
                </div>
                <section className='pebble-section'>
                    <h3 className='pebble-section-title'>Start</h3>
                    <div className='pebble-start'>
                        <button className='pebble-link-button' data-command='pebble.newProject' onClick={run('pebble.newProject')}><span className='codicon codicon-new-folder' />New Project…</button>
                        <button className='pebble-link-button' data-command='pebble.newPackage' onClick={run('pebble.newPackage')}><span className='codicon codicon-package' />New Package…</button>
                        <button className='pebble-link-button' data-command='pebble.newPlugin' onClick={run('pebble.newPlugin')}><span className='codicon codicon-extensions' />New Plugin…</button>
                        <button className='pebble-link-button' data-command='workspace:openFolder' onClick={run('workspace:openFolder')}><span className='codicon codicon-folder-opened' />Open Folder…</button>
                        <button className='pebble-link-button' onClick={run('workspace:openRecent')}><span className='codicon codicon-history' />Open Recent…</button>
                    </div>
                </section>
                {this.recent.length > 0 && <section className='pebble-section'>
                    <h3 className='pebble-section-title'>Recent</h3>
                    <div className='pebble-start'>{this.recent.map(r => {
                        const uri = new URI(r);
                        return <button key={r} className='pebble-link-button' title={uri.path.fsPath()} onClick={() => this.workspace.open(uri, { preserveWindow: true })}>
                            <span className='codicon codicon-folder' />{uri.path.base}<span className='pebble-muted pebble-small pebble-ellipsis'>{uri.path.dir.fsPath()}</span>
                        </button>;
                    })}</div>
                </section>}
                <EnvironmentView environment={this.environment} />
            </div>
        </div>;
    }
}

/** About dialog with the Pebble Workbench identity, followed by Theia's own details and extension list. */
@injectable()
export class PebbleAboutDialog extends AboutDialog {
    @inject(UpdateStatusSource) @optional() protected readonly updates: UpdateStatusSource | undefined;

    /** The update channel and the last check; nothing in a build without updates. */
    protected renderUpdates(): React.ReactNode {
        const s = this.updates?.status;
        if (!s || s.state === 'disabled') { return undefined; }
        const when = s.lastCheck ? new Date(s.lastCheck).toLocaleString() : undefined;
        const result = !when ? 'not yet' : s.lastResult === 'failed' ? `failed (${when})` : s.lastResult === 'found' ? `found ${s.version ?? 'an update'} (${when})` : `up to date (${when})`;
        const channel = s.channel === 'alpha' ? 'alpha (releases and pre-releases)' : 'stable (releases only)';
        return <div className='pebble-muted pebble-small'>Update channel: {channel}{s.mode === 'none' ? ', updates off' : s.mode === 'manual' ? ', manual' : ''}. Last check for updates: {result}.</div>;
    }

    protected override renderHeader(): React.ReactNode {
        const version = this.applicationInfo?.version;
        return <>
            <div className='pebble-about'>
                <div className='pebble-logo' role='img' aria-label='Pebble Workbench logo' />
                <div>
                    <h3>Pebble Workbench{version ? ` ${version}` : ''}</h3>
                    <div className='pebble-muted'>Local IDE for Pebble watchfaces and watchapps. Built on Eclipse Theia and Electron.</div>
                    {this.renderUpdates()}
                    <div className='pebble-muted pebble-small'>Third-party licenses: THIRD-PARTY-NOTICES.txt in the installation&apos;s resources folder.</div>
                </div>
            </div>
            {super.renderHeader()}
        </>;
    }
}

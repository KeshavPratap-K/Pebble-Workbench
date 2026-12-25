import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ContextMenuRenderer, ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common/command';
import * as React from '@theia/core/shared/react';
import { Diagnostic } from '../common/pebble-runtime-protocol.js';
import { PLATFORM_SPECS } from '../common/platforms.js';
import { AppSizeView } from './pebble-app-size.js';
import { EnvironmentView, PebbleEnvironment } from './pebble-environment.js';
import { PebbleModel } from './pebble-model.js';
import { PEBBLE_ENVIRONMENT_MENU, PEBBLE_PROJECT_MENU, openToolbarMenu } from './pebble-toolbar.js';
import { PebbleVersions, VersionNews, VersionPickers } from './pebble-versions.js';

/**
 * Pebble panel: the project and what runs, then the development environment. Build/Run/Stop/Clean live on the main toolbar and in
 * the Pebble menu, so they are not repeated here.
 */
@injectable()
export class PebbleWidget extends ReactWidget {
    static readonly ID = 'pebble-workbench';
    static readonly LABEL = 'Pebble';

    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(PebbleEnvironment) protected readonly environment!: PebbleEnvironment;
    @inject(ContextMenuRenderer) protected readonly menus!: ContextMenuRenderer;
    @inject(PebbleVersions) protected readonly versionControl!: PebbleVersions;

    @postConstruct()
    protected init(): void {
        this.id = PebbleWidget.ID;
        this.title.label = PebbleWidget.LABEL;
        this.title.caption = 'Pebble: project and environment';
        this.title.closable = true;
        this.title.iconClass = 'codicon codicon-package';
        this.addClass('pebble-workbench-panel');
        this.toDispose.push(this.model.onDidChange(() => this.update()));
        this.update();
    }

    protected run(command: string): void { void this.commands.executeCommand(command); }

    protected diagnostic(d: Diagnostic, i: number): React.ReactNode {
        return <div key={i} className={`pebble-diagnostic ${d.severity}`}>
            {d.message}{d.action && <span className='pebble-action'>{d.action}</span>}
        </div>;
    }

    /**
     * Every known platform, for information. Outlined in red: the ones the project builds for and the active SDK has;
     * the rest are shown disabled. The Run target is chosen elsewhere (the toolbar, the platform commands).
     */
    protected renderTargets(): React.ReactNode {
        const targets = this.model.versions?.targets ?? [];
        return targets.length > 0 && <div className='pebble-chips' role='list' aria-label='Target platforms'>{targets.map(t => {
            const name = PLATFORM_SPECS[t.id as keyof typeof PLATFORM_SPECS]?.model;
            const kind = t.declared && t.supported !== false ? 'declared' : 'inactive';
            return <span key={t.id} role='listitem' data-platform={t.id} data-kind={kind} className={`pebble-chip ${kind}`}
                aria-disabled={kind !== 'declared'} title={`${name ?? t.id}: ${t.note}`}>{t.id}</span>;
        })}</div>;
    }

    protected renderProject(): React.ReactNode {
        const { project, projectUri, projectDiagnostic, state, selectedPlatform } = this.model;
        const icon = <span className='pebble-summary-icon codicon codicon-package' aria-hidden='true' />;
        if (!project) {
            return <>
                <div className='pebble-summary'>{icon}<div className='pebble-summary-text'><h2>No project</h2><p>{projectUri ? 'The open folder is not a Pebble project.' : 'No Pebble project is open.'}</p></div></div>
                {projectUri && projectDiagnostic && this.diagnostic(projectDiagnostic, 0)}
                <div className='pebble-project-start'>
                    <button className='theia-button main' data-command='pebble.newProject' disabled={state.operation !== 'none'} onClick={() => this.run('pebble.newProject')}>New Project</button>
                    <button className='theia-button secondary' data-command='workspace:openFolder' onClick={() => this.run('workspace:openFolder')}>Open Folder</button>
                </div>
            </>;
        }
        const name = project.displayName ?? project.name;
        const folder = project.dir.split(/[\\/]/).pop();
        const spec = selectedPlatform && PLATFORM_SPECS[selectedPlatform];
        return <>
            <div className='pebble-summary'>{icon}
                <div className='pebble-summary-text'>
                    <h2 className='pebble-project-name' title={`${name}\n${project.dir}`}>{name}</h2>
                    <p className='pebble-run-target' title={spec ? undefined : 'None of the project\'s targets can run with the active SDK.'}>{spec ? `Runs on ${spec.model} (${selectedPlatform})` : 'No target can run'}</p>
                    {folder !== name && <p className='pebble-small' title={project.dir}>Folder: {folder}</p>}
                </div>
                <div className='pebble-summary-actions'>
                    <button className='pebble-icon-button codicon codicon-ellipsis' data-menu='project' title='Project actions' aria-label='Project actions' aria-haspopup='menu' onClick={e => openToolbarMenu(this.menus, PEBBLE_PROJECT_MENU, e.currentTarget)} />
                </div>
            </div>
            {this.renderTargets()}
        </>;
    }

    protected renderActivity(): React.ReactNode {
        const { state, leftoverEmulator, lastDiagnostics } = this.model;
        const busy = state.operation !== 'none';
        const op = !busy ? 'Idle' : state.operation === 'versions' ? 'Changing versions…' : `${state.operation[0].toUpperCase()}${state.operation.slice(1)}…`;
        const running = (state.emulators ?? []).map(e => e.platform);
        const emulator = running.length ? `${running.join(', ')} ${running.length > 1 ? 'are' : 'is'} running` : leftoverEmulator.length ? 'an emulator from an earlier session is running' : 'no emulator is running';
        return <>
            <div className='pebble-card filled pebble-activity' role='status'>
                <span className={`pebble-dot ${busy ? 'busy' : 'ok'}`} /><span className='pebble-list-text pebble-state'>{op}<span className='pebble-muted'> · {emulator}</span></span>
            </div>
            {leftoverEmulator.length > 0 && <div className='pebble-diagnostic warning'>
                An emulator from an earlier session is still running.
                <span className='pebble-action'><button className='pebble-link-button' data-command='pebble.stop' onClick={() => this.run('pebble.stop')}>Stop it</button></span>
            </div>}
            {lastDiagnostics.map((d, i) => this.diagnostic(d, i))}
        </>;
    }

    protected render(): React.ReactNode {
        return <div className='pebble-panel pebble-overview'>
            <section className='pebble-section pebble-project' aria-label='Project'>
                {this.renderProject()}
                {this.model.project && <AppSizeView sizes={this.model.appSize} selected={this.model.selectedPlatform} />}
                {this.renderActivity()}
            </section>
            <EnvironmentView environment={this.environment} news={<VersionNews control={this.versionControl} />} versions={<VersionPickers control={this.versionControl} />}
                openMenu={anchor => openToolbarMenu(this.menus, PEBBLE_ENVIRONMENT_MENU, anchor)} />
        </div>;
    }
}

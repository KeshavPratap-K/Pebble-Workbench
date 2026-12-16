import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common/command';
import * as React from '@theia/core/shared/react';
import { Diagnostic } from '../common/pebble-runtime-protocol.js';
import { PLATFORM_SPECS } from '../common/platforms.js';
import { EnvironmentView, PebbleEnvironment } from './pebble-environment.js';
import { PebbleModel } from './pebble-model.js';
import { PebbleVersions, VersionRows } from './pebble-versions.js';

/**
 * Pebble panel: development environment and project status. Build/Run/Stop/Clean live on the main toolbar and in
 * the Pebble menu, so they are not repeated here.
 */
@injectable()
export class PebbleWidget extends ReactWidget {
    static readonly ID = 'pebble-workbench';
    static readonly LABEL = 'Pebble';

    @inject(PebbleModel) protected readonly model!: PebbleModel;
    @inject(CommandService) protected readonly commands!: CommandService;
    @inject(PebbleEnvironment) protected readonly environment!: PebbleEnvironment;
    @inject(PebbleVersions) protected readonly versionControl!: PebbleVersions;

    @postConstruct()
    protected init(): void {
        this.id = PebbleWidget.ID;
        this.title.label = PebbleWidget.LABEL;
        this.title.caption = 'Pebble: environment and project';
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

    protected renderRuntime(): React.ReactNode {
        return <EnvironmentView environment={this.environment} compact versions={<VersionRows control={this.versionControl} />}>
            {this.model.leftoverEmulator.length > 0 && <div className='pebble-diagnostic warning'>
                An emulator from an earlier session is still running.
                <span className='pebble-action'><button className='pebble-link-button' data-command='pebble.stop' onClick={() => this.run('pebble.stop')}>Stop it</button></span>
            </div>}
        </EnvironmentView>;
    }

    /**
     * Every known platform, for information. Outlined in red: the ones the project builds for and the active SDK has;
     * the rest are shown disabled. The Run target is chosen elsewhere (Run on below, the platform commands).
     */
    protected renderTargets(): React.ReactNode {
        const { selectedPlatform, versions } = this.model;
        const targets = versions?.targets ?? [];
        const spec = selectedPlatform && PLATFORM_SPECS[selectedPlatform];
        return <>
            <div className='pebble-row pebble-targets'><span className='pebble-label'>Targets</span>
                <span className='pebble-chips pebble-grow' role='list' aria-label='Target platforms'>{targets.map(t => {
                    const name = PLATFORM_SPECS[t.id as keyof typeof PLATFORM_SPECS]?.model;
                    const kind = t.declared && t.supported !== false ? 'declared' : 'inactive';
                    return <span key={t.id} role='listitem' data-platform={t.id} data-kind={kind} className={`pebble-chip ${kind}`}
                        aria-disabled={kind !== 'declared'} title={`${name ?? t.id}: ${t.note}`}>{t.id}</span>;
                })}</span>
            </div>
            <div className='pebble-row'><span className='pebble-label'>Run on</span>
                <span className='pebble-grow pebble-ellipsis pebble-run-target' title={spec ? undefined : 'None of the project\'s targets can run with the active SDK.'}>
                    {spec ? `${spec.model} (${selectedPlatform})` : <span className='pebble-muted'>No target can run</span>}
                </span>
            </div>
        </>;
    }

    protected renderProject(): React.ReactNode {
        const { project, projectUri, projectDiagnostic, state } = this.model;
        if (!project) {
            return <section className='pebble-section pebble-project'>
                <h3 className='pebble-section-title'>Project</h3>
                {projectUri && projectDiagnostic ? this.diagnostic(projectDiagnostic, 0) : <p className='pebble-muted' style={{ margin: '0 0 8px' }}>No Pebble project is open.</p>}
                <div className='pebble-row'>
                    <button className='theia-button' data-command='pebble.newProject' disabled={state.operation !== 'none'} onClick={() => this.run('pebble.newProject')}>New Project</button>
                    <button className='theia-button secondary' data-command='workspace:openFolder' onClick={() => this.run('workspace:openFolder')}>Open Folder</button>
                </div>
            </section>;
        }
        const folder = project.dir.split(/[\\/]/).pop();
        return <section className='pebble-section pebble-project'>
            <h3 className='pebble-section-title'>Project</h3>
            <div className='pebble-row'><span className='pebble-label'>Name</span><span className='pebble-grow pebble-ellipsis pebble-project-name' title={project.dir}>{project.displayName ?? project.name}</span></div>
            <div className='pebble-row'><span className='pebble-label'>Folder</span><span className='pebble-grow pebble-ellipsis pebble-muted' title={project.dir}>{folder}</span></div>
            {this.renderTargets()}
        </section>;
    }

    protected renderActivity(): React.ReactNode {
        const { state, leftoverEmulator, lastDiagnostics } = this.model;
        const busy = state.operation !== 'none';
        const op = !busy ? 'Idle' : state.operation === 'versions' ? 'Changing versions…' : `${state.operation[0].toUpperCase()}${state.operation.slice(1)}…`;
        const running = state.emulators ?? [];
        const emulator = running.length ? `running (${running.map(e => e.platform).join(', ')})` : leftoverEmulator.length ? 'running from an earlier session' : 'not running';
        return <section className='pebble-section pebble-activity'>
            <h3 className='pebble-section-title'>Activity</h3>
            <div className='pebble-row'><span className='pebble-label'>Status</span>
                <span className='pebble-status pebble-state'><span className={`pebble-dot ${busy ? 'busy' : 'ok'}`} />{op} · Emulator: {emulator}</span>
            </div>
            {lastDiagnostics.map((d, i) => this.diagnostic(d, i))}
        </section>;
    }

    protected render(): React.ReactNode {
        return <div className='pebble-panel'>
            {this.renderRuntime()}
            {this.renderProject()}
            {this.renderActivity()}
        </div>;
    }
}

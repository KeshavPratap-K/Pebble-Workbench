import * as React from '@theia/core/shared/react';
import { inject, injectable, interfaces, postConstruct } from '@theia/core/shared/inversify';
import {
    AbstractViewContribution, ApplicationShell, FrontendApplicationContribution, ReactWidget, Widget, WidgetFactory, bindViewContribution
} from '@theia/core/lib/browser';
import { codicon } from '@theia/core/lib/browser/widgets/widget';
import { ConfirmDialog } from '@theia/core/lib/browser/dialogs';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { Command, CommandRegistry } from '@theia/core/lib/common/command';
import { Emitter } from '@theia/core/lib/common/event';
import { MessageService } from '@theia/core/lib/common/message-service';
import { PreferenceScope, PreferenceService } from '@theia/core/lib/common/preferences';
import { AIChatContribution } from '@theia/ai-chat-ui/lib/browser/ai-chat-ui-contribution';
import { PluginViewRegistry } from '@theia/plugin-ext/lib/main/browser/view/plugin-view-registry';
import { VSXExtensionsModel } from '@theia/vsx-registry/lib/browser/vsx-extensions-model';
import { AI_AGENT, AI_SETUP_PROVIDERS, AiAgentId } from '../common/pebble-preferences.js';
import { PebbleWorkbenchService, SkillId, SkillStatus, SkillTargetId } from '../common/pebble-runtime-protocol.js';

/**
 * The AI panel. With no agent chosen it offers three: the official Claude Code and Codex extensions
 * (installed through the Extensions view's own path, with its sources and checks) or GitHub Copilot in
 * Theia's AI Chat. Once one is chosen, that agent's own view takes this panel's place in the right side
 * bar, and Theia's AI Chat stays off unless the agent is Copilot (Theia's `enableAI` preference, off by
 * default). Switching is the panel again, from a button in the agent's own header.
 */

/** Theia's AI switch (ai-ide 1.77); on only while the agent is GitHub Copilot. */
const ENABLE_AI = 'ai-features.AiEnable.enableAI';
const CHAT_VIEW = 'chat-view-widget';
const COPILOT_SIGN_IN = 'copilot.signIn';
const container = (id: string) => `workbench.view.extension.${id}`;

export interface AgentInfo {
    id: AiAgentId;
    label: string;
    by: string;
    blurb: string;
    /** The official extension on Open VSX. */
    extension?: string;
    /** View containers of that extension, preferred first (the secondary side bar one, which Theia puts on the right). */
    containers: string[];
    /** Where Pebble's skill goes for this agent. */
    skillTarget: SkillTargetId;
}

export const AGENTS: readonly AgentInfo[] = [
    {
        id: 'claude-code', label: 'Claude Code', by: 'Anthropic', extension: 'anthropic.claude-code',
        containers: [container('claude-sidebar-secondary'), container('claude-sidebar')], skillTarget: 'claude',
        blurb: 'Anthropic\'s official extension. You sign in with your Claude account or an API key in its own view.',
    },
    {
        id: 'codex', label: 'ChatGPT Codex', by: 'OpenAI', extension: 'openai.chatgpt',
        containers: [container('codexSecondaryViewContainer'), container('codexViewContainer')], skillTarget: 'shared',
        blurb: 'OpenAI\'s official extension. You sign in with ChatGPT or an API key in its own view.',
    },
    {
        id: 'copilot', label: 'GitHub Copilot', by: 'GitHub', containers: [], skillTarget: 'shared',
        blurb: 'Theia\'s AI Chat with your Copilot subscription. Sign in to GitHub needs the GitHub Copilot CLI (npm install -g @github/copilot).',
    },
];

const plugin = (id: string) => `plugin-view-container:${id}`;
/** Widgets that show an agent: each extension's view containers, and Theia's AI Chat. */
export const AGENT_WIDGETS = [CHAT_VIEW, ...AGENTS.flatMap(a => a.containers.map(plugin))];

export const AI_SWITCH_COMMAND: Command = { id: 'pebble.ai.switch', label: 'Switch AI Agent...', category: 'Pebble', iconClass: codicon('arrow-swap') };

@injectable()
export class PebbleAgents {
    @inject(PreferenceService) protected readonly preferences!: PreferenceService;
    @inject(VSXExtensionsModel) protected readonly extensions!: VSXExtensionsModel;
    @inject(PluginViewRegistry) protected readonly views!: PluginViewRegistry;
    @inject(CommandRegistry) protected readonly commands!: CommandRegistry;
    @inject(ApplicationShell) protected readonly shell!: ApplicationShell;
    @inject(MessageService) protected readonly messages!: MessageService;
    @inject(AIChatContribution) protected readonly chat!: AIChatContribution;
    @inject(PebbleWorkbenchService) protected readonly service!: PebbleWorkbenchService;
    @inject(WindowService) readonly windows!: WindowService;

    protected readonly changed = new Emitter<void>();
    readonly onDidChange = this.changed.event;
    busy: AiAgentId | undefined;
    failure: string | undefined;
    skills: SkillStatus[] = [];
    skillBusy = false;

    @postConstruct()
    protected init(): void {
        this.extensions.onDidChange(() => this.changed.fire());
        this.preferences.onPreferenceChanged(e => { if (e.preferenceName === AI_AGENT) { this.changed.fire(); } });
    }

    get chosen(): AgentInfo | undefined {
        const id = this.preferences.get<string>(AI_AGENT, '');
        return AGENTS.find(a => a.id === id);
    }

    /** Theia lists versioned ids (`publisher.name@1.0.0`) in the publisher's spelling (`Anthropic.claude-code`). */
    installed(agent: AgentInfo): boolean {
        const id = agent.extension?.toLowerCase();
        return !id || [...this.extensions.installed].some(i => i.replace(/@[^@]*$/, '').toLowerCase() === id);
    }

    async choose(agent: AgentInfo): Promise<void> {
        if (this.busy) { return; }
        this.busy = agent.id;
        this.failure = undefined;
        this.changed.fire();
        try {
            if (agent.extension && !this.installed(agent)) {
                const extension = await this.extensions.resolve(agent.extension);
                // The Extensions view's own installation: its sources, checks, confirmations and messages.
                await extension.install();
                // Theia's list of installed extensions follows the deployment a moment later.
                for (const end = Date.now() + 30000; !this.installed(agent) && Date.now() < end;) { await new Promise(r => setTimeout(r, 300)); }
                if (!this.installed(agent)) {
                    this.failure = `${agent.label} was not installed.`;
                    return;
                }
            }
            await this.preferences.set(AI_AGENT, agent.id, PreferenceScope.User);
            await this.preferences.set(ENABLE_AI, agent.id === 'copilot' ? true : undefined, PreferenceScope.User);
            await this.addRuntimeSkill(agent.skillTarget);
            await this.show(agent);
            if (agent.id === 'copilot' && this.commands.isEnabled(COPILOT_SIGN_IN)) {
                await this.commands.executeCommand(COPILOT_SIGN_IN);
            }
        } catch (e) {
            this.failure = (e as Error)?.message ?? String(e);
        } finally {
            this.busy = undefined;
            this.changed.fire();
        }
    }

    /** Puts the agent's own view where this panel is, and closes this panel and every other agent's view. */
    async show(agent: AgentInfo): Promise<boolean> {
        let widget: Widget | undefined;
        if (agent.id === 'copilot') {
            widget = await this.chat.openView({ activate: true, reveal: true });
        } else {
            // A new extension's views appear once Theia has loaded its contributions.
            for (const end = Date.now() + 60000; !widget && Date.now() < end;) {
                for (const id of agent.containers) {
                    widget = widget ?? await this.views.openViewContainer(id);
                }
                if (!widget) { await new Promise(r => setTimeout(r, 500)); }
            }
            if (!widget) {
                this.failure = `${agent.label} is installed but shows no view yet. Reload the window, then open the AI panel again.`;
                return false;
            }
            await this.shell.activateWidget(widget.id);
        }
        for (const id of AGENT_WIDGETS) {
            if (id !== widget.id) { await this.shell.closeWidget(id); }
        }
        await this.shell.closeWidget(PebbleAgentsWidget.ID);
        return true;
    }

    /**
     * At start: 0.1.x settings are migrated, Theia's AI Chat is closed unless the agent is Copilot, and
     * this panel is shown when there is no usable agent. Returns whether the panel is needed.
     */
    async start(): Promise<boolean> {
        await this.preferences.ready;
        const old = this.preferences.inspect<string[]>(AI_SETUP_PROVIDERS)?.globalValue;
        if (old !== undefined) {
            // 0.1.x AI Setup. Only its Copilot path still exists (Theia's chat); the others are now extensions.
            if (!this.chosen && Array.isArray(old) && old.includes('copilot')) {
                await this.preferences.set(AI_AGENT, 'copilot', PreferenceScope.User);
            }
            await this.preferences.set(AI_SETUP_PROVIDERS, undefined, PreferenceScope.User);
        }
        const agent = this.chosen;
        if (agent?.id !== 'copilot') {
            if (this.preferences.inspect<boolean>(ENABLE_AI)?.globalValue !== undefined && agent) {
                await this.preferences.set(ENABLE_AI, undefined, PreferenceScope.User);
            }
            await this.shell.closeWidget(CHAT_VIEW);
        }
        if (!agent) { return true; }
        await (this.extensions as unknown as { initialized: Promise<void> }).initialized;
        return !this.installed(agent);
    }

    // ---------------------------------------------------------------- Pebble's skill for agents

    async loadSkill(): Promise<void> {
        try {
            this.skills = (await this.service.skillOverview()).skills;
        } catch (e) {
            this.skills = [];
            console.warn('No skill status', e);
        }
        this.changed.fire();
    }

    /**
     * Choosing an agent adds Pebble Workbench's own skill (where to run `pebble`, where the SDK documentation is) for it,
     * unless a copy is there already. It is shipped with the IDE; nothing is downloaded. Remove skill in this panel takes it away.
     */
    protected async addRuntimeSkill(target: SkillTargetId): Promise<void> {
        try {
            await this.loadSkill();
            const skill = this.skills.find(s => s.id === 'pebble-workbench-runtime');
            if (skill?.available && skill.locations.find(l => l.target === target)?.state === 'not-installed' && !skill.otherCopies.some(c => c.covers === target)) {
                const [result] = await this.service.installSkills([{ id: 'pebble-workbench-runtime', targets: [target] }]);
                if (result?.outcome === 'failed') { console.warn('Pebble skill not installed:', result.message); }
                await this.loadSkill();
            }
        } catch (e) {
            console.warn('Pebble skill not installed', e);
        }
    }

    async changeSkill(id: SkillId, target: SkillTargetId, install: boolean): Promise<void> {
        this.skillBusy = true;
        this.changed.fire();
        try {
            const run = (confirmed: boolean) => install
                ? this.service.installSkills([{ id, targets: [target], overwriteModified: confirmed }]).then(r => r[0])
                : this.service.uninstallSkill(id, target, confirmed);
            let result = await run(false);
            if (result?.outcome === 'needs-confirmation' && await new ConfirmDialog({
                title: install ? 'Replace your changes?' : 'Remove your changes?', ok: install ? 'Replace' : 'Remove',
                msg: `${result.message} ${(result.changed ?? []).join(', ')}`,
            }).open()) {
                result = await run(true);
            }
            if (result && result.outcome !== 'needs-confirmation') {
                void (result.outcome === 'failed' ? this.messages.error(result.message) : this.messages.info(result.message));
            }
        } catch (e) {
            void this.messages.error(`The skill could not be ${install ? 'installed' : 'removed'}: ${(e as Error).message}`);
        } finally {
            this.skillBusy = false;
            await this.loadSkill();
        }
    }
}

@injectable()
export class PebbleAgentsWidget extends ReactWidget {
    static readonly ID = 'pebble-ai-agents';
    static readonly LABEL = 'AI';

    @inject(PebbleAgents) protected readonly agents!: PebbleAgents;

    @postConstruct()
    protected init(): void {
        this.id = PebbleAgentsWidget.ID;
        this.title.label = PebbleAgentsWidget.LABEL;
        this.title.caption = 'AI: choose an agent';
        this.title.closable = true;
        this.title.iconClass = codicon('sparkle');
        this.addClass('pebble-agents-widget');
        this.toDispose.push(this.agents.onDidChange(() => this.update()));
        void this.agents.loadSkill();
        this.update();
    }

    protected render(): React.ReactNode {
        const { agents } = this;
        const chosen = agents.chosen;
        const missing = chosen && !agents.installed(chosen);
        return <div className='pebble-agents'>
            <h2>{chosen && !missing ? 'Switch AI agent' : 'Choose an AI agent'}</h2>
            <p className='pebble-agents-muted'>
                {missing ? `${chosen.label} is chosen but no longer installed. Install it again or choose another agent.`
                    : 'Its own view then takes this panel\'s place. You can switch later with the button in its header.'}
            </p>
            {AGENTS.map(agent => this.renderAgent(agent, agent.id === chosen?.id))}
            {agents.failure && <div className='pebble-agents-failure' role='alert'>{agents.failure}</div>}
            {chosen && agents.skills.map(skill => this.renderSkill(chosen, skill))}
            <p className='pebble-agents-muted'>
                Extensions come from your extension sources (Open VSX by default) and run with your user rights. Each agent sends what you
                share with it to its provider, under that provider&apos;s terms.
            </p>
        </div>;
    }

    protected renderAgent(agent: AgentInfo, current: boolean): React.ReactNode {
        const { agents } = this;
        const installed = agents.installed(agent);
        const label = agents.busy === agent.id ? (agent.extension && !installed ? 'Installing...' : 'Opening...')
            : agent.id === 'copilot' ? 'Sign in to GitHub' : installed ? (current ? 'Open' : 'Use') : 'Install';
        return <section key={agent.id} className='pebble-agents-card' data-agent={agent.id} data-current={current || undefined}>
            <div className='pebble-agents-head'>
                <span className='pebble-agents-name'>{agent.label}</span>
                <span className='pebble-agents-muted'>{agent.by}</span>
                {current && <span className='pebble-agents-badge'>Current</span>}
                {agent.extension && installed && !current && <span className='pebble-agents-badge'>Installed</span>}
            </div>
            <div className='pebble-agents-blurb'>{agent.blurb}</div>
            <button className='theia-button pebble-agents-choose' disabled={!!agents.busy} onClick={() => agents.choose(agent)}>
                {agents.busy === agent.id && <span className={`${codicon('loading')} theia-animation-spin`} />}{label}
            </button>
        </section>;
    }

    protected renderSkill(agent: AgentInfo, skill: SkillStatus): React.ReactNode {
        const { agents } = this;
        const here = skill.locations.find(l => l.target === agent.skillTarget);
        if (!here) { return undefined; }
        const ours = here.state === 'managed' || here.state === 'modified';
        const outdated = ours && here.revision !== skill.localRevision;
        const download = !!skill.downloadUrl;
        const state = here.state === 'external' ? 'A copy of your own is installed.'
            : ours ? (outdated ? `Installed; a newer version is ${download ? 'pinned' : 'included'}.` : 'Installed.') : 'Not installed.';
        const what = download
            ? <>{skill.description} By {skill.publisher}, downloaded from <a href={skill.downloadUrl} onClick={e => { e.preventDefault(); agents.windows.openNewWindow(skill.downloadUrl!, { external: true }); }}>GitHub</a> at a pinned commit when you add it. The skill has no license file upstream, so Pebble Workbench does not ship it; your copy comes from GitHub only when you add it.</>
            : <>Tells the agent how to run Pebble commands in your WSL runtime and where the Pebble SDK documentation is.</>;
        return <section key={skill.id} className='pebble-agents-skill' data-skill={skill.id} data-skill-state={here.state}>
            <div className='pebble-agents-head'>
                <span className='pebble-agents-name'>{download ? skill.title : 'Pebble Workbench skill'}</span>
                <span className='pebble-agents-muted'>for {agent.id === 'claude-code' ? 'Claude Code' : 'Codex and Copilot'}</span>
            </div>
            <div className='pebble-agents-blurb'>{what} {state}</div>
            <div className='pebble-agents-blurb pebble-agents-muted' title={here.path}>{here.path}</div>
            <div className='pebble-agents-actions'>
                {(!ours || outdated) && here.state !== 'external' && <button className='theia-button secondary' disabled={agents.skillBusy || !skill.available}
                    title={skill.unavailableReason} onClick={() => agents.changeSkill(skill.id, agent.skillTarget, true)}>{outdated ? 'Update' : download ? 'Add skill' : 'Install skill'}</button>}
                {ours && <button className='theia-button secondary' disabled={agents.skillBusy} onClick={() => agents.changeSkill(skill.id, agent.skillTarget, false)}>Remove skill</button>}
            </div>
        </section>;
    }
}

@injectable()
export class PebbleAgentsContribution extends AbstractViewContribution<PebbleAgentsWidget> implements FrontendApplicationContribution, TabBarToolbarContribution {
    @inject(PebbleAgents) protected readonly agents!: PebbleAgents;
    @inject(FrontendApplicationStateService) protected readonly appState!: FrontendApplicationStateService;

    constructor() {
        super({
            widgetId: PebbleAgentsWidget.ID, widgetName: PebbleAgentsWidget.LABEL,
            defaultWidgetOptions: { area: 'right', rank: 100 }, toggleCommandId: 'pebble.ai.toggle',
        });
    }

    onStart(): void {
        void this.appState.reachedState('ready').then(async () => {
            if (await this.agents.start()) { await this.openView({ activate: false, reveal: false }); }
        });
    }

    override registerCommands(commands: CommandRegistry): void {
        super.registerCommands(commands);
        commands.registerCommand(AI_SWITCH_COMMAND, { execute: () => this.openView({ activate: true, reveal: true }) });
    }

    registerToolbarItems(toolbar: TabBarToolbarRegistry): void {
        toolbar.registerItem({
            id: AI_SWITCH_COMMAND.id, command: AI_SWITCH_COMMAND.id, tooltip: 'Switch AI agent', priority: 990,
            // A view container with one view hands Theia its inner view, so the container is found among the parents.
            isVisible: (w: unknown) => {
                for (let at = w instanceof Widget ? w : undefined; at; at = at.parent ?? undefined) {
                    if (AGENT_WIDGETS.includes(at.id)) { return true; }
                }
                return false;
            },
        });
    }
}

export function bindPebbleAgents(bind: interfaces.Bind): void {
    bind(PebbleAgents).toSelf().inSingletonScope();
    bind(PebbleAgentsWidget).toSelf();
    bind(WidgetFactory).toDynamicValue(ctx => ({ id: PebbleAgentsWidget.ID, createWidget: () => ctx.container.get(PebbleAgentsWidget) })).inSingletonScope();
    bindViewContribution(bind, PebbleAgentsContribution);
    bind(FrontendApplicationContribution).toService(PebbleAgentsContribution);
    bind(TabBarToolbarContribution).toService(PebbleAgentsContribution);
}

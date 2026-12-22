# AI agents

Pebble Workbench has one **AI** panel on the right. It uses the agents' own official tools. It adds
no model, agent or chat of its own.

## Choose an agent

Open the **AI** panel on the right side bar. Without an agent it offers three:

| Choice | What happens | Sign-in |
|---|---|---|
| Claude Code | Installs Anthropic's official `anthropic.claude-code` extension | In its own view: your Claude account or an API key |
| ChatGPT Codex | Installs OpenAI's official `openai.chatgpt` extension | In its own view: ChatGPT or an API key |
| GitHub Copilot | Turns on Eclipse Theia's AI Chat and starts the GitHub sign-in | Needs the GitHub Copilot CLI (`npm install -g @github/copilot`) |

Extensions are installed like any other: from your extension sources (Open VSX by default), with the
same checks and confirmations as the **Extensions** view. Updates and removal are in that view too.

The chosen agent's own view then takes the AI panel's place on the right side bar, and the choice is
kept. Theia's AI Chat stays off unless the agent is GitHub Copilot.

To change the agent, click **Switch AI agent** in the header of the agent's view, or run
**Pebble: Switch AI Agent...**. The AI panel comes back with your agent at the top and its skills below;
the other agents are under **Switch to another agent**. The setting is `pebble.ai.agent`.

Each agent's own terms apply. Agents send what you share with them, and what their tools read, to
their provider. They can read and change files and run commands after the confirmations they ask
for.

## Pebble skills

Choosing an agent adds Pebble Workbench's `pebble-workbench-runtime` skill for it, unless you have a
copy already. It tells the agent how to run Pebble commands in the IDE's WSL runtime, and to read the
[Pebble SDK documentation](https://developer.repebble.com/llms.txt) before it uses a Pebble API. It
ships with the IDE; nothing is downloaded. **Remove skill** in the AI panel takes it away.

The panel also offers Core Devices'
[Pebble watchface skill](https://github.com/coredevices/pebble-watchface-agent-skill), which teaches
an agent to make watchfaces and watchapps. **Add skill** downloads it from GitHub at a commit pinned
in Pebble Workbench and checks every file against its pinned hash. It is not shipped with the IDE.

Skills go to `~/.claude/skills` for Claude Code, or to `~/.agents/skills` for Codex and Copilot.
Pebble Workbench changes only the files it wrote. A skill is guidance, not a security boundary, and an
agent may not load or follow it.

## Environment variables

Inside the IDE, terminals and extensions see `PEBBLE_WORKBENCH=1`, `PEBBLE_WSL_DISTRO`,
`PEBBLE_WSL_USER`, `PEBBLE_WSL_PEBBLE_TOOL` and `PEBBLE_WSL_PYTHON`.

## Status in the alpha

The panel and the agent's view are tested with stand-in extensions. No real agent has completed a
request through the IDE. Treat every agent as untested.

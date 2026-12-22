# DevMind: AI Coding Agent, Chat & Autocomplete

[![Installs](https://img.shields.io/visual-studio-marketplace/i/singhji-tech.devmind-agent?label=installs&color=4b8cf7)](https://marketplace.visualstudio.com/items?itemName=singhji-tech.devmind-agent)
[![Rating](https://img.shields.io/visual-studio-marketplace/r/singhji-tech.devmind-agent?color=4b8cf7)](https://marketplace.visualstudio.com/items?itemName=singhji-tech.devmind-agent&ssr=false#review-details)
[![Open VSX](https://img.shields.io/open-vsx/dt/singhji-tech/devmind-agent?label=Open%20VSX&color=4b8cf7)](https://open-vsx.org/extension/singhji-tech/devmind-agent)

DevMind is an AI coding agent for **VS Code, Cursor and Windsurf**. Ask for a change in plain words, or say it out loud. DevMind plans the work, edits every file it needs, shows each edit as a diff you keep or undo, and runs your build and tests to check itself.

![DevMind planning, editing two files and running the tests](https://devmind.singhjitech.com/shots/agent-demo.gif)

**Why developers pick DevMind**

- **An agent that finishes the job.** It thinks before each step, writes a plan you can watch, finds the right code with a local codebase index, edits across files, and fixes what your tests catch. Turn on **Deep** for hard problems.
- **Nothing changes without you.** Every edit is a diff with Keep and Undo, and every request saves a checkpoint you can restore.
- **Checks its own UI work.** It opens your app in a real browser, clicks through it, reads console errors and looks at screenshots.
- **Speak or paste.** Voice input in English, Hindi or Hinglish, and pasted screenshots it can read.
- **MCP tools.** Connect GitHub, databases, Jira, Figma and more, the same way as in Cursor and Claude.
- **You decide what runs.** Ask every time, auto-run tests and builds, or always allow, per command, site and tool.
- **Built for freelancers and agencies.** Turn a client's brief into an estimate, a priced Word proposal and a task list. `/proposal`
- **Fair pricing in ₹ and $.** Free plan to start. Paid plans from ₹799 a month.

Built by [SinghJi Tech](https://singhjitech.com) · [devmind.singhjitech.com](https://devmind.singhjitech.com)

## Everything it does

- **Agent mode.** Describe the change. DevMind lists folders, reads and searches files, and edits across as many files as the task needs.
- **Diff first.** Every edited file is highlighted in the editor: added lines in green, removed lines marked. Keep, Undo or open a side-by-side Diff per file, or Keep all / Undo all at once.
- **Checkpoints.** Each request saves a checkpoint. One click restores your files and the chat to how they were before that request, including files the agent created.
- **Runs your commands.** DevMind can run your build, tests and linter and fix what fails. It asks before running a command unless you turn on auto-run.
- **Project rules.** DevMind follows `.devmind/rules.md`, `AGENTS.md`, `.cursorrules` and `.github/copilot-instructions.md`.
- **Memory.** Tell it a lasting preference ("we use pnpm", "tests go next to the file") and it remembers it on your machine.
- **Client-to-code.** Turn a client's brief (PDF, Word, email) into a scoped plan with hour ranges, a priced Word proposal and a task list the agent builds one task at a time. Change requests get re-estimated; weekly client updates are written from your commits. Type `/proposal` to start.
- **Voice input.** Press the mic in the chat box and speak in English, Hindi or Hinglish; the text lands in the box to edit and send.
- **Hindi and Hinglish replies** if you choose. Code stays in English.
- **Drag and drop.** Drop files or folders onto the chat to add them as context (hold Shift when dragging inside VS Code).
- **Follows your theme.** Light or dark, the chat matches your editor.
- **Ask mode.** Questions and explanations without touching files.
- **Inline autocomplete** while you type.
- **Stays in your workspace.** The agent can't read or write outside the folder you opened.

## Get started

1. Install **DevMind** from the VS Code Marketplace or Open VSX, or run:
   ```bash
   code --install-extension singhji-tech.devmind-agent
   ```
2. Click the DevMind icon in the Activity Bar, then **Sign in**.
3. Log in on devmind.singhjitech.com with your Gmail address and the 6-digit code we email you. You're sent back to your editor, already connected. No API key to copy.

## Plans

| Plan | Price | Requests a day |
|------|-------|----------------|
| Free | ₹0 / $0 | 20 |
| Solo | ₹799 / $9.99 a month | 100 |
| Pro | ₹1,699 / $19.99 a month | 500 |
| Team | ₹1,399 / $15.99 per seat a month | 2,000 |

One agent request counts once, however many files it reads or edits. Paid plans also include a fair-use monthly AI allowance; normal daily coding stays well inside it. Manage your plan at [devmind.singhjitech.com](https://devmind.singhjitech.com).

## Keyboard shortcuts

| Action | Windows / Linux | Mac |
|--------|-----------------|-----|
| Explain selected code | `Ctrl+Shift+E` | `Cmd+Shift+E` |
| Fix bugs in selection | `Ctrl+Shift+F` | `Cmd+Shift+F` |
| Generate code | `Ctrl+Shift+G` | `Cmd+Shift+G` |
| Explain current file | `Ctrl+Shift+D` | `Cmd+Shift+D` |

Right-click selected code for more actions, or type `/` in the chat for commands.

## Settings

| Setting | Default | What it does |
|---------|---------|--------------|
| `devmind.agent.autoRunCommands` | `false` | Run terminal commands without asking each time |
| `devmind.replyLanguage` | `english` | Reply in English, Hindi or Hinglish |
| `devmind.proposal.dayRate` | `0` | Your day rate for proposal prices (asked the first time) |
| `devmind.enableInline` | `true` | Inline autocomplete |
| `devmind.inlineDelay` | `350` | Autocomplete delay in ms |
| `devmind.dashboardUrl` | `https://devmind.singhjitech.com` | Dashboard used for sign in |
| `devmind.serverUrl` | `https://api.devmind.singhjitech.com` | DevMind API |

## Privacy

Your sign-in key is kept in your editor's secure storage. Code is sent to DevMind only as context for the request you make, and DevMind doesn't train on your code. Rules and memories stay in your repository and on your machine.

## Support

Email [official@singhjitech.com](mailto:official@singhjitech.com) or open an issue on [GitHub](https://github.com/TheAakashSingh/devmind-extension/issues).

DevMind is a product of **SinghJi Tech**.

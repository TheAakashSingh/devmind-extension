# DevMind — AI Coding Agent by SinghJi Tech

DevMind is an AI coding agent for VS Code, Cursor and Windsurf. Ask for a change in plain words: DevMind reads your project, edits every file the change needs, shows each edit as a diff you can keep or undo, and runs your build and tests to check its own work.

Built by [SinghJi Tech](https://singhjitech.com) · Website: [devmind.singhjitech.com](https://devmind.singhjitech.com)

![DevMind agent panel in VS Code](https://devmind.singhjitech.com/shots/agent-panel.png)

## What DevMind does

- **Agent mode.** Describe the change. DevMind lists folders, reads and searches files, and edits across as many files as the task needs.
- **Diff first.** Every edited file is highlighted in the editor: added lines in green, removed lines marked. Keep, Undo or open a side-by-side Diff per file, or Keep all / Undo all at once.
- **Checkpoints.** Each request saves a checkpoint. One click restores your files and the chat to how they were before that request, including files the agent created.
- **Runs your commands.** DevMind can run your build, tests and linter and fix what fails. It asks before running a command unless you turn on auto-run.
- **Project rules.** DevMind follows `.devmind/rules.md`, `AGENTS.md`, `.cursorrules` and `.github/copilot-instructions.md`.
- **Memory.** Tell it a lasting preference ("we use pnpm", "tests go next to the file") and it remembers it on your machine.
- **Client-to-code.** Turn a client's brief (PDF, Word, email) into a scoped plan with hour ranges, a priced Word proposal and a task list the agent builds one task at a time. Change requests get re-estimated; weekly client updates are written from your commits. Type `/proposal` to start.
- **Hindi and Hinglish.** Replies in Hindi or Hinglish if you choose, and voice input in all three. Code stays in English.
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

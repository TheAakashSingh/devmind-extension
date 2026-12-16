# Changelog

## 1.1.0

- **Client-to-code.** Run `/proposal` (or *DevMind: New proposal from requirement*) and pick a client's PDF, Word file, email or pasted brief. DevMind writes a scoped plan with hour ranges per task, saves it as `.devmind/plan.json` and `.devmind/tasks.md`, and opens a panel with the estimate and price.
- Export a priced proposal as a Word file, ready to send.
- Build the plan one task at a time with **Build next task** or `/nexttask`; the agent ticks the task off when it's done.
- **Change requests** are re-estimated against the plan and show the hours they add or remove before you accept them.
- **Client update** (`/clientupdate`) writes a weekly progress report from your commits, as Markdown and Word.
- **Hindi and Hinglish.** Set `devmind.replyLanguage` to get replies in Hindi or Hinglish. Code, file names and commands stay in English.
- **Voice input.** The mic button opens voice input; speak in English, Hindi or Hinglish and send the text to the chat box. It is never sent until you press send.

## 1.0.2

- Fixed: the panel showed the Sign in card even when you were already signed in.
- Messages you send while the agent is working now appear inside its step list, where you sent them.

## 1.0.1

- Pause and resume the agent while it works, or stop it, from the bar above the input.
- Send extra instructions while the agent is working; it picks them up on its next step.
- The changed-files list folds into one line and opens with a click, so a long list no longer covers the chat.
- DevMind logo now shows in the activity bar and the panel header.

## 1.0.0

First release under SinghJi Tech (`singhji-tech.devmind-agent`).

- Agent mode that reads and edits across files, with inline diffs and Keep / Undo / Diff per file.
- Checkpoints for every request.
- Runs your build and tests, asking first unless auto-run is on.
- Project rules (`.devmind/rules.md`, `AGENTS.md`, `.cursorrules`) and local memory.
- One-click sign in from the editor.
- New logo and theme.

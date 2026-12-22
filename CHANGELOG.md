# Changelog

## 1.5.0

- **Deep mode** for hard, multi-step work: the **Deep** button in the chat box uses DeepSeek's bigger model. Paid plans; each Deep request counts as 3. Steps with pictures automatically use the standard model, which can read images.
- **Codebase search.** The agent can now ask where something lives in plain words ("where is the OTP email sent") and gets the most relevant code straight away, from a local index of your project that updates as you edit. In our tests it found the right file first 9 times out of 12, in under 10 ms.
- **Better autocomplete.** Switched to fill-in-the-middle completion: about 60% more suggestions exactly right in our tests, faster, and it no longer repeats the code after your cursor. Autocomplete no longer uses up your daily requests.
- Fixed: timers on browser and MCP calls kept running after the call finished.
- Every release now runs an automated test suite (permissions, codebase search, MCP servers, browser) before it's published.

## 1.4.1

- **DevMind Browser tab.** When the agent tests your web app, it now opens in a live tab beside your code, like Cursor's browser tab: address bar, back, reload, open in your own browser, and a count of console errors. You can click, scroll and type in it yourself while the agent works, and a badge shows what the agent is doing. The page sizes itself to the tab.
- Choose where the browser appears in Settings: a tab in the editor (default), a separate window, or hidden with screenshots in the chat.
- New command: **DevMind: Open Browser**.

## 1.4.0

- **Tests your web app in a real browser.** The agent opens your app in Chrome, Edge, Chromium or Brave, clicks and types through it, reads console errors and failed requests, and looks at screenshots, then fixes what it finds. Screenshots show in the chat. Runs in the background unless you turn on Show the browser window.
- **Paste screenshots.** Paste or drop a screenshot (or attach an image) and DevMind reads it: a bug, an error dialog, a design to build.
- **MCP tools.** Connect databases, GitHub, Jira, Figma and any other MCP server, local or remote, in the same format as Cursor and Claude. Add servers in settings or `.devmind/mcp.json`; `.cursor/mcp.json` and `.vscode/mcp.json` work too. Project-defined servers only start after you allow them.
- **Settings and permissions in the chat** (⋯ → Settings and permissions): choose whether terminal commands ask every time, run tests and builds on their own, or always run; the same for opening sites and using MCP tools. **Always allow** on any request adds it to a list you can edit.
- **Upgrade from the editor.** Plan buttons in Settings open checkout for that plan; your editor picks up the new plan when you come back.

## 1.3.1

- Fixed: bullet lists in replies showed large gaps between items.
- After DevMind has finished a few tasks for you, it asks once whether you'd like to rate it.
- Clearer Marketplace listing with an animated demo.

## 1.3.0

- **Voice input inside VS Code.** Press the mic in the chat box, speak in English, Hindi or Hinglish, and the text appears in the box, ready to edit and send. It records with your computer's own recorder (arecord on Linux, the built-in recorder on Windows, sox or ffmpeg on macOS). Set your language with `devmind.voiceLanguage`.
- **Drag and drop.** Drop files or folders onto the chat to add them as context. Project folders are listed for the agent to open what it needs; files from outside the project are attached. In VS Code, hold Shift while dropping.
- **New design.** The chat follows your VS Code theme (light or dark), the agent's work shows as a timeline with a live plan, and the chat box is a single card with mode, intent, files, attach and mic in one row. Fits narrow sidebars.
- Fixed: a "Quick verify: run lint/tests" line was added to the end of some replies.
- Fixed: the "finish signing in in your browser" status stayed after signing in, and the account page showed old numbers after signing out.

## 1.2.0

- **A smarter agent.** Agent mode now thinks before each step (DeepSeek thinking mode) and keeps its reasoning across the whole request, so complex, multi-file work holds together.
- **Live plan.** For bigger tasks the agent writes a step-by-step plan you can watch tick off in the chat.
- **No more loops.** Reading the same file again is answered from memory, and the agent is pushed to act instead of re-exploring.
- **Checks its own work.** After editing, it runs your project's build or tests and fixes what fails.
- **Shorter, clearer replies.** One line on what was done, then the files changed and what was checked.
- **Understands short requests.** "fix it" or "now fix" act on the most likely meaning instead of stopping to ask. Old Client-to-code plans in `.devmind/` are ignored unless you mention a task.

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

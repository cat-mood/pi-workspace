# pi-workspace

A Codex-style workspace for the [Pi](https://pi.dev) coding agent, right in the terminal:

- **Project chats sidebar** on the left: every project with its chat history. Open any chat or start a new one in any folder.
- **Live status** for each chat: green `◉` the agent is working, yellow `◆` it waits for your answer, blue `●` with a bold title: it finished while you were elsewhere and you haven't seen it yet, like an unread message. The status shows across Pi windows and on collapsed projects (`◉2 ◆1 ●3`).
- **Parallel chats**: switch chats while the agent is working; it keeps going in the background.
- **Plan mode** (`/plan`): the agent explores read-only, asks clarifying questions, proposes a numbered plan, then executes it with a progress checklist.
- **Footer**: the active model and your remaining Codex quota (5-hour and weekly).

## Install

Requires Pi 1.8 (`pi --version`). macOS or Linux.

```bash
pi install git:github.com/cat-mood/pi-workspace
```

Restart Pi. The sidebar appears in fullscreen mode (Pi's default) when the terminal is at least 72 columns wide.

Then add this to `~/.pi/agent/keybindings.json`. Parallel chats use `Ctrl+R`, which Pi also binds to "rename" in `/resume`; without this line Pi prints a shortcut-conflict warning on every start.

```json
{ "app.session.rename": "alt+r" }
```

If you installed `npm:pi-parallel-sessions` before, remove it (`pi remove npm:pi-parallel-sessions@<version>`). This package ships its own copy.

Update with `pi update --extensions`. Remove with `pi remove git:github.com/cat-mood/pi-workspace`.

## Use

**Sidebar**

| Action | Mouse | Keyboard |
|---|---|---|
| Focus the sidebar | — | `←` in an empty input, or `Ctrl+Shift+B` |
| Back to the input | — | `→` or `Esc` |
| Open a chat | click | `↑` `↓`, `Enter` |
| Expand or collapse a project | click | `Enter` on the project |
| New chat in a project | `+` at the right of the project | `n` |
| New chat in any folder | `+ Open folder…` | `/project-chats <path>` (relative to `~`) |

Projects appear from Pi's chat history. To keep some projects listed even without chats, create `~/.pi/agent/project-chats/config.json`:

```json
{ "pinned": ["~/work/app", "~/work/api"] }
```

**Unread chats.** A chat is marked unread (blue `●`, bold title) when its run finishes while it isn't in front of you: you're in another chat, or the terminal window is out of focus. It becomes read as soon as it's on screen in the focused window, however you got there: the sidebar, `/sessions`, or switching back to the terminal. A chat that finishes while you watch it is never marked.

**Parallel chats.** Opening another chat keeps the current one running, including its unsent draft. `/sessions` (or `Ctrl+R`) lists the chats live in this window; `Ctrl+K` there stops one. All live chats share one Pi process, so quitting Pi stops them all.

Before a command with `sudo` or `rm -rf`, you are asked to confirm: allow once, allow everything in this chat until Pi exits, or deny. Two chats in the same window can't write the same files at the same time: the second write is rejected, and the agent sees why.

**Plan mode.** `/plan` toggles it (`⏸ plan` in the footer). The agent can read code and run read-only commands, plus git branch work: `fetch`, `pull`, `clone`, `checkout`/`switch`, creating branches, `worktree add`. `commit`, `push`, `merge`, `reset` and file edits are blocked. After the plan, choose *Execute*, *Stay in plan mode* or *Refine*. During execution the checklist sits above the input and the footer shows `📋 2/5`.

**Footer.** `model: <name>` and `Codex left: 5h 43% · week 83%`. The quota is read through the [Codex CLI](https://github.com/openai/codex) and its login (`codex app-server`) every 5 minutes; `/codex-quota` refreshes it now. Without the Codex CLI the quota is hidden.

## Security

Extensions run inside Pi with your user's permissions. Read the code before installing; it's all in `extensions/`. The sudo / rm -rf confirmation and plan mode's command filter are guards against mistakes, not a sandbox: they match command text.

## Credits

Includes modified copies of the plan mode and questionnaire examples from [Pi](https://github.com/earendil-works/pi) and of [pi-parallel-sessions](https://github.com/liushihao456/pi-sessions). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE)

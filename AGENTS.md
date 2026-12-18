# AGENTS.md

Guide for AI agents (and humans) changing this repo. Users install it as a Pi package: `pi install git:github.com/cat-mood/pi-workspace`.

## Layout

| Path | What | Owner |
|---|---|---|
| `extensions/project-chats.ts` | Sidebar, chat status (busy/waiting/done), switching and creating chats | ours |
| `extensions/codex-quota.ts` | Footer: active model, Codex 5h/week quota via `codex app-server` | ours |
| `extensions/plan-mode/` | `/plan` mode | modified copy of a Pi example |
| `extensions/questionnaire.ts` | `questionnaire` tool (clarifying questions) | unmodified copy of a Pi example |
| `extensions/pi-parallel-sessions/` | Parallel chats in one Pi process | modified copy of `pi-parallel-sessions@0.2.8` |
| `tests/smoke.py` | End-to-end sidebar test in a real Pi TUI | ours |
| `tests/unread.py` | End-to-end unread marks with parallel chats and a fake slow model | ours |
| `package.json` | Pi package manifest (`pi.extensions`) | ours |

## Pi internals we depend on

Tested on Pi 1.8. These are not public API, so check them first when a Pi update breaks something:

- The sidebar wraps the fullscreen layout: it reads `tui.layoutRoot` and calls `setLayoutRoot()` (only in fullscreen, `isViewportTUI`). Pi has no getter.
- `←` focus uses `ctx.ui.onTerminalInput` and recognizes Pi's editor by its `actionHandlers` map.
- Sidebar clicks run through a hidden `/project-chats` command (`pi.sendUserMessage`), because `switchSession`/`newSession` exist only on command contexts.
- New chats in another folder: Pi 1.8 `newSession()` has no `cwd`, so we write a session header file and `switchSession()` to it.
- Parallel chats are reached through `globalThis.__PI_SESSIONS_HOST__` (the `ParallelHost` type in `project-chats.ts`). If the fork changes, keep that type in sync.

## Chat status

Each chat writes `<agent dir>/project-chats/activity/<pid>-<sha256(session path)>.json` every 5 s (`working`, `waiting`). Sidebars poll every second. Records from dead pids or older than 20 s are ignored. One file per chat, not per process, because parallel chats share a process.

- working: `agent_start` → `agent_settled`
- waiting: `ui_prompt_start` → `ui_prompt_end`. The parallel-sessions host parks the main chat in an endless custom UI while you're in another chat, so that case is excluded.
- unread: on `agent_settled` (not aborted), if the chat is not on screen, write `completed/<sha256>`. "On screen" means the terminal has focus and, with parallel chats, `host.activeId` is this chat. The owning chat checks once a second (and when it opens) and deletes the marker when it is on screen.
- Terminal focus: Pi enables focus reporting (`\e[?1004h`) in fullscreen but consumes `\e[I` / `\e[O` before extension input listeners, so we read them from a `process.stdin` `data` listener (one per process, `globalThis.__PROJECT_CHATS_FOCUS__`).

## Rules

- Keep changes small. Prefer Pi's extension API and existing patterns over new abstractions.
- In the copied code, mark our edits with a `Local fork` comment, or list them in `THIRD_PARTY_NOTICES.md`. Keep the MIT notices there. When updating a copy from upstream, re-apply our edits.
- Commands that contain `sudo` or `rm -rf` trigger a confirmation from the parallel-sessions extension, including in your own Pi session. In tests, clean up with Python (`shutil.rmtree`) instead.
- Update `README.md` when behavior, keys or setup change.

## Test

```bash
python3 tests/smoke.py
python3 tests/unread.py
```

Both start Pi in a pty with a temporary home and check the UI end to end. `unread.py` installs this repo as a package and sends focus events (`\e[O`, `\e[I`) itself. To test agent behavior (plan mode, parallel chats, status colors) without a real model, load a test extension that registers a fake provider with `createFauxCore` from `@earendil-works/pi-ai`. Scripted answers can include tool calls (`fauxToolCall`), and a response factory can `await` a delay to keep the agent busy.

Before a commit, at least load the package:

```bash
pi -e . --no-session
```

There should be no "Extension issues" at startup.

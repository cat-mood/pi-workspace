import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { getAgentDir, SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { HStack, isViewportTUI, matchesKey, rgbColor, stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";

const COMMAND = "project-chats";
const FOCUS = "ctrl+shift+b";
const WIDTH = 31;
const MIN_COLS = 72;
const HOME = homedir();
// Optional always-listed projects: <agent dir>/project-chats/config.json, e.g. {"pinned": ["~/work/app"]}.
// Missing folders are skipped; every other project appears from chat history.
function readPinned(): string[] {
  try {
    const { pinned } = JSON.parse(readFileSync(resolve(getAgentDir(), "project-chats", "config.json"), "utf8"));
    if (!Array.isArray(pinned)) return [];
    return pinned.filter((dir): dir is string => typeof dir === "string")
      .map(dir => resolve(HOME, dir === "~" || dir.startsWith("~/") ? HOME + dir.slice(1) : dir))
      .filter(dir => existsSync(dir));
  } catch { return []; }
}
const PINNED = readPinned();
const HEARTBEAT_MS = 5_000;
const GREEN = rgbColor(39, 174, 96);
const BLUE = rgbColor(65, 145, 255);
const YELLOW = rgbColor(241, 196, 15);

type Activity = { pid: number; cwd: string; path: string; working: boolean; waiting: boolean };
const activityDir = () => resolve(getAgentDir(), "project-chats", "activity");
const completedDir = () => resolve(getAgentDir(), "project-chats", "completed");
const chatKey = (path: string) => createHash("sha256").update(path).digest("hex");
const listFiles = (dir: string) => {
  try { return readdirSync(dir).sort(); } catch { return []; }
};

function readActivity(): Activity[] {
  const dir = activityDir();
  const now = Date.now();
  const active: Activity[] = [];
  for (const file of listFiles(dir)) {
    // One record per chat: with pi-parallel-sessions, several chats share one Pi process.
    if (!/^[1-9]\d*-[0-9a-f]{64}\.json$/.test(file)) continue;
    const pid = Number.parseInt(file, 10);
    try {
      const { cwd, path, working, waiting, updated } = JSON.parse(readFileSync(resolve(dir, file), "utf8"));
      if (typeof updated !== "number" || Math.abs(now - updated) > 4 * HEARTBEAT_MS ||
          typeof cwd !== "string" || !isAbsolute(cwd) || typeof path !== "string" || !isAbsolute(path) ||
          typeof working !== "boolean") continue;
      process.kill(pid, 0); // A killed Pi cannot leave a permanent Working badge.
      active.push({ pid, cwd, path, working, waiting: waiting === true });
    } catch { /* Missing, stale or unreadable record. */ }
  }
  return active;
}

// Whether this terminal window has focus (focus reporting, \e[?1004h, which Pi's fullscreen mode turns on).
// Pi consumes the focus events before extensions see them, so read them from stdin directly.
// One listener per process: all parallel chats share the terminal.
function terminalFocus(): { focused: boolean } {
  const shared = globalThis as { __PROJECT_CHATS_FOCUS__?: { focused: boolean } };
  if (!shared.__PROJECT_CHATS_FOCUS__) {
    const state = { focused: true };
    process.stdin.on("data", chunk => {
      const text = String(chunk);
      const lost = text.lastIndexOf("\x1b[O");
      const gained = text.lastIndexOf("\x1b[I");
      if (lost !== gained) state.focused = gained > lost;
    });
    shared.__PROJECT_CHATS_FOCUS__ = state;
  }
  return shared.__PROJECT_CHATS_FOCUS__;
}

function trackActivity(ctx: ExtensionContext) {
  const path = ctx.sessionManager.getSessionFile();
  if (!path) return;
  const dir = activityDir();
  const file = resolve(dir, `${process.pid}-${chatKey(path)}.json`);
  // "Unread" marker: the chat finished while you weren't looking at it.
  const unread = resolve(completedDir(), chatKey(path));
  const focus = terminalFocus();
  const onScreen = () => {
    if (!focus.focused) return false;
    const host = parallelHost();
    const me = host?.listLive().find(live => live.sessionFile === path);
    return !host || !me || host.activeId === me.id;
  };
  // Opening the chat (sidebar, /sessions, switching back to this terminal) marks it read.
  const checkRead = () => { if (existsSync(unread) && onScreen()) rmSync(unread, { force: true }); };
  checkRead();
  const markRead = setInterval(checkRead, 1_000).unref();
  const record = { cwd: ctx.cwd, path, working: false, waiting: false };
  const update = () => {
    // pi-parallel-sessions parks the main chat in a never-ending custom UI while you're in another chat.
    // That is not a question for you, so don't show it as waiting.
    const host = parallelHost();
    const parked = host?.parentHandoffActive === true &&
      host.listLive().find(live => live.id === "__parent__")?.sessionFile === path;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const state = { ...record, waiting: record.waiting && !parked, updated: Date.now() };
      writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch { /* Activity is optional; never interrupt a chat on a write error. */ }
  };
  update();
  const timer = setInterval(update, HEARTBEAT_MS).unref();
  return {
    setWorking(working: boolean, finished = false) {
      try {
        if (working) rmSync(unread, { force: true });
        if (finished && !onScreen()) {
          mkdirSync(dirname(unread), { recursive: true, mode: 0o700 });
          writeFileSync(unread, "", { mode: 0o600 });
        }
      } catch { /* An unavailable unread marker must not interrupt a chat. */ }
      record.working = working;
      update();
    },
    setWaiting(waiting: boolean) {
      record.waiting = waiting;
      update();
      if (waiting) setTimeout(update, 300).unref(); // Re-check once the prompt (or handoff) is on screen.
    },
    stop() {
      clearInterval(timer);
      clearInterval(markRead);
      try { unlinkSync(file); } catch { /* Record already gone. */ }
    },
  };
}

type Action = { kind: "new"; cwd: string } | { kind: "resume"; path: string } | { kind: "folder" };
type Row = { kind: "project"; cwd: string; count: number; working: number; waiting: number; unread: number } | { kind: "chat"; cwd: string; path: string; title: string } | { kind: "folder" };

const clean = (text: string) => stripTerminalSequences(text).replace(/[\s\p{Cc}]+/gu, " ").trim();
const shortPath = (cwd: string) => cwd === HOME || cwd.startsWith(HOME + sep) ? `~${cwd.slice(HOME.length)}` : cwd;
const isDir = async (cwd: string) => (await stat(cwd).catch(() => undefined))?.isDirectory() ?? false;

function customStorage(ctx: ExtensionContext) {
  const dir = ctx.sessionManager.getSessionDir();
  return dir && dir !== SessionManager.create(ctx.cwd).getSessionDir() ? dir : undefined;
}

async function newChat(ctx: ExtensionCommandContext, cwd: string) {
  if (cwd === ctx.cwd) {
    await ctx.newSession();
    return;
  }
  if (!ctx.sessionManager.getSessionFile()) throw new Error("Cross-project chats require session storage (no --no-session).");
  if (!(await isDir(cwd))) throw new Error(`Not a directory: ${cwd}`);

  // Pi 1.8 can resume in another cwd, but newSession() has no cwd option. Seed a native header, with no messages.
  const session = SessionManager.create(cwd, customStorage(ctx));
  const path = session.getSessionFile()!;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(session.getHeader())}\n`, { flag: "wx", mode: 0o600 });
  const result = await ctx.switchSession(path);
  if (result.cancelled) await unlink(path);
}

function mount(tui: TUI, theme: Theme, ctx: ExtensionContext, dispatch: (action: Action) => void) {
  // Pi 1.8 exposes the layout setter but not a getter. Wrap the existing root; don't patch the renderer.
  if (!isViewportTUI(tui)) return;
  const viewport = tui as typeof tui & { layoutRoot?: Component; getFocusedComponent(): Component | null };
  const original = viewport.layoutRoot;
  if (!original) return;
  const cwd = ctx.cwd;
  const sessionPath = ctx.sessionManager.getSessionFile();
  const storage = customStorage(ctx);
  // Shared by every chat in this Pi process, so switching chats doesn't collapse open folders.
  const shared = globalThis as { __PROJECT_CHATS_EXPANDED__?: Set<string> };
  const expanded = shared.__PROJECT_CHATS_EXPANDED__ ??= new Set();
  expanded.add(cwd);
  let selectCurrent = false;
  let activity = readActivity();
  let completed = new Set(listFiles(completedDir()));
  const chatStatus = (path: string) => activity.some(record => record.path === path && record.waiting) ? "waiting"
    : activity.some(record => record.path === path && record.working) ? "working"
    : completed.has(chatKey(path)) ? "unread" : "idle";
  const projects = new Map<string, (Row & { kind: "chat" })[]>([...new Set([...PINNED, cwd])].map(dir => [dir, []]));
  let rows: Row[] = [];
  let cursor = 0;
  let offset = 0;
  let loading: AbortController | undefined;
  let previousFocus: Component | null = null;
  let focused = false;
  const pageSize = () => Math.max(1, tui.terminal.rows - 2);
  const scroll = (value: number) => { offset = Math.max(0, Math.min(value, rows.length - pageSize())); };
  const reveal = () => scroll(Math.min(cursor, Math.max(offset, cursor - pageSize() + 1)));

  function rebuild(preferred = rows[cursor]) {
    rows = [{ kind: "folder" }];
    for (const [dir, chats] of projects) {
      const states = chats.map(chat => chatStatus(chat.path));
      const count = (state: string) => states.filter(item => item === state).length;
      rows.push({ kind: "project", cwd: dir, count: chats.length, working: count("working"), waiting: count("waiting"), unread: count("unread") });
      if (expanded.has(dir)) rows.push(...chats);
    }
    const selected = rows.findIndex(row => preferred && row.kind === preferred.kind && (
      row.kind === "folder" || (preferred.kind === "project" && row.cwd === preferred.cwd) ||
      (row.kind === "chat" && preferred.kind === "chat" && row.path === preferred.path)
    ));
    cursor = selected < 0 ? Math.min(cursor, rows.length - 1) : selected;
    // Focus asked for the open chat; it may only appear after the session list loads.
    const current = rows.findIndex(row => row.kind === "chat" && row.path === sessionPath);
    if (selectCurrent && current >= 0) { cursor = current; selectCurrent = false; }
    if (focused) reveal(); else scroll(offset);
    tui.requestRender();
  }

  async function refresh() {
    loading?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    loading = controller;
    try {
      const sessions = await (storage ? SessionManager.listAll(storage, undefined, signal) : SessionManager.listAll(undefined, signal));
      if (signal.aborted) return;
      projects.clear();
      for (const dir of [...PINNED, cwd]) projects.set(dir, []);
      for (const dir of [...new Set(sessions.map(chat => chat.cwd))].filter(isAbsolute).sort()) {
        if (!projects.has(dir)) projects.set(dir, []);
      }
      for (const chat of sessions) {
        const title = clean(chat.name || (chat.messageCount ? chat.firstMessage : "")) || "New chat";
        projects.get(chat.cwd)?.push({ kind: "chat", cwd: chat.cwd, path: chat.path, title });
      }
      for (const record of activity) {
        if (!projects.has(record.cwd)) projects.set(record.cwd, []);
        const chats = projects.get(record.cwd)!;
        if (record.path !== sessionPath && !chats.some(chat => chat.path === record.path)) {
          chats.unshift({ kind: "chat", cwd: record.cwd, path: record.path, title: "New chat" });
        }
      }
      const current = projects.get(cwd)!;
      if (sessionPath && !current.some(chat => chat.path === sessionPath)) {
        current.unshift({ kind: "chat", cwd, path: sessionPath, title: clean(ctx.sessionManager.getSessionName() || "New chat") });
      }
      rebuild();
    } catch (error) {
      if (!signal.aborted) ctx.ui.notify(`Project chats: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  function blur() {
    if (focused) {
      focused = false;
      if (viewport.getFocusedComponent() === panel) tui.setFocus(previousFocus);
    }
  }

  function choose(newInProject = false) {
    const row = rows[cursor];
    if (!row) return;
    if (row.kind === "project" && !newInProject) {
      if (expanded.has(row.cwd)) expanded.delete(row.cwd); else expanded.add(row.cwd);
      rebuild(row);
      return;
    }
    blur();
    if (row.kind === "folder") dispatch(row);
    else if (newInProject) dispatch({ kind: "new", cwd: row.cwd });
    else if (row.kind === "chat" && row.path !== sessionPath) dispatch({ kind: "resume", path: row.path });
  }

  const panel: Component = {
    invalidate() {},
    capturesViewportInput: true,
    render(width) {
      scroll(offset);
      const title = theme.fg("accent", theme.bold(" Projects"));
      const green = (text: string) => theme.style(text, { fg: GREEN });
      const blue = (text: string) => theme.style(text, { fg: BLUE });
      const yellow = (text: string) => theme.style(text, { fg: YELLOW });
      const hint = focused ? theme.fg("dim", " ↑↓ Enter · n new · →/Esc") :
        ` ← focus ${green("◉")} busy ${yellow("◆")} you ${blue("●")} new`;
      const lines = rows.slice(offset, offset + pageSize()).map((row, i) => {
        const selected = focused && offset + i === cursor;
        const current = row.kind === "chat" && row.path === sessionPath;
        const standard = (text: string) => theme.fg(selected || current ? "accent" : "text", text);
        let label: string;
        if (row.kind === "chat") {
          const state = chatStatus(row.path);
          const dot = state === "waiting" ? yellow("◆") : state === "working" ? green("◉") : state === "unread" ? blue("●") : standard(current ? "○" : "·");
          label = `   ${dot} ${standard(state === "unread" ? theme.bold(row.title) : row.title)}`;
        } else if (row.kind === "project") {
          const badges = (row.waiting ? yellow(`◆${row.waiting} `) : "") + (row.working ? green(`◉${row.working} `) : "") + (row.unread ? blue(`●${row.unread} `) : "");
          label = ` ${expanded.has(row.cwd) ? "▾" : "▸"} ${badges}${standard(`${clean(shortPath(row.cwd))} (${row.count})`)}`;
        } else {
          label = standard(" + Open folder…");
        }
        const prefix = selected ? standard("›") : " ";
        const text = truncateToWidth(prefix + label, row.kind === "project" ? width - 3 : width);
        return row.kind === "project" ? text + " ".repeat(Math.max(0, width - 3 - visibleWidth(text))) + " + " : text;
      });
      return [title, ...lines, ...Array<string>(Math.max(0, pageSize() - lines.length)).fill(""), hint]
        .map(line => truncateToWidth(line, width));
    },
    handleInput(data) {
      if (matchesKey(data, "right") || matchesKey(data, "escape") || matchesKey(data, FOCUS)) blur();
      else if (matchesKey(data, "up")) cursor = Math.max(0, cursor - 1);
      else if (matchesKey(data, "down")) cursor = Math.min(rows.length - 1, cursor + 1);
      else if (matchesKey(data, "return")) choose();
      else if (matchesKey(data, "n")) choose(true);
      else return;
      reveal();
      tui.requestRender();
    },
    handleMouse(event: TuiMouseEvent) {
      if (event.type === "wheel") {
        scroll(offset + Math.trunc(event.wheelDelta ?? 0));
        return { handled: true };
      }
      if (event.button !== "left") return;
      if (event.type === "click") {
        if (event.y === 0) void refresh();
        const i = offset + event.y - 1;
        if (event.y > 0 && event.y <= pageSize() && rows[i]) {
          cursor = i;
          choose(rows[i].kind === "project" && event.x >= event.width - 3);
        }
      }
      // Don't let panel clicks start selections in the transcript.
      return { handled: true };
    },
  };
  const divider: Component = { invalidate() {}, render: () => Array<string>(tui.terminal.rows).fill(theme.fg("dim", "│")) };
  const visible = ({ width }: { width: number }) => width >= MIN_COLS && tui.terminal.rows >= 5;
  const layout = new HStack([
    { component: panel, basis: WIDTH, shrink: 0, visible },
    { component: divider, basis: 1, shrink: 0, visible },
    { component: original, basis: 0, grow: 1 },
  ]);
  viewport.setLayoutRoot(layout);
  rebuild();
  void refresh();
  const activityTimer = setInterval(() => {
    const next = readActivity();
    const files = listFiles(completedDir());
    const changed = JSON.stringify(next) !== JSON.stringify(activity);
    if (!changed && files.length === completed.size && files.every(file => completed.has(file))) return;
    activity = next;
    completed = new Set(files);
    rebuild();
    if (changed) void refresh();
  }, 1_000).unref();
  function focus() {
    if (!visible({ width: tui.terminal.columns })) return false;
    if (!focused) {
      previousFocus = viewport.getFocusedComponent();
      focused = true;
      // Start from the open chat, not the top of the list. Re-open its folder if it was collapsed.
      expanded.add(cwd);
      selectCurrent = true;
      tui.setFocus(panel);
      rebuild();
    }
    void refresh();
    return true;
  }
  const stopListening = ctx.ui.onTerminalInput(data => {
    if (!matchesKey(data, "left") || tui.hasOverlay()) return;
    // /reload focuses a loader while mounting extensions. Check the live chat editor on keypress.
    const active = viewport.getFocusedComponent();
    if (active && "actionHandlers" in active && active.actionHandlers instanceof Map &&
        ctx.ui.getEditorText() === "" && focus()) return { consume: true };
  });
  return {
    refresh,
    focus,
    dispose() {
      clearInterval(activityTimer);
      stopListening();
      loading?.abort();
      blur();
      if (viewport.layoutRoot === layout) viewport.setLayoutRoot(original);
    },
  };
}

// Public state of pi-parallel-sessions (npm:pi-parallel-sessions@0.2.8), which keeps several chats alive in one Pi.
type ParallelHost = {
  activeId: string;
  parentHandoffActive?: boolean;
  listLive(): { id: string; sessionFile?: string }[];
  openSavedSessionAsLive(path: string, cwd: undefined, ctx: ExtensionCommandContext): Promise<{ id: string }>;
  createChildFromContext(ctx: ExtensionCommandContext, cwd: string): Promise<{ id: string }>;
  activateFromContext(ctx: ExtensionCommandContext, id: string): Promise<void>;
};
const parallelHost = () => (globalThis as { __PI_SESSIONS_HOST__?: ParallelHost }).__PI_SESSIONS_HOST__;

export default function (pi: ExtensionAPI) {
  let sidebar: ReturnType<typeof mount>;
  let activity: ReturnType<typeof trackActivity>;
  let pending: Action | undefined;
  let switching = false;
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    activity = trackActivity(ctx);
    ctx.ui.setWidget(COMMAND, (tui, theme) => {
      sidebar = mount(tui, theme, ctx, action => {
        if (pending || switching) return;
        pending = action;
        // Route UI events through a command context, not a session event handler.
        pi.sendUserMessage(`/${COMMAND}`, { expandPromptTemplates: true });
      });
      return { render: () => [], invalidate() {}, dispose: () => sidebar?.dispose() };
    });
  });
  pi.on("agent_start", () => { activity?.setWorking(true); });
  pi.on("agent_settled", event => { activity?.setWorking(false, !event.aborted); void sidebar?.refresh(); });
  // Extension dialogs (questionnaire, plan "what next?", confirmations) wait for you.
  pi.on("ui_prompt_start", () => { activity?.setWaiting(true); });
  pi.on("ui_prompt_end", () => { activity?.setWaiting(false); });
  pi.on("session_shutdown", () => { activity?.stop(); });
  pi.on("session_info_changed", () => { void sidebar?.refresh(); });

  function focus(ctx: ExtensionContext) {
    if (!sidebar?.focus()) ctx.ui.notify(`Project chats need fullscreen and at least ${MIN_COLS} columns.`, "info");
  }
  pi.registerShortcut(FOCUS, { description: "Focus project chats", handler: focus });
  pi.registerCommand(COMMAND, {
    description: "Focus project chats or start a chat in a folder: /project-chats [path]",
    async handler(args, ctx) {
      if (ctx.mode !== "tui") return;
      const action = pending;
      pending = undefined;
      const arg = args.trim();
      if (!action && !arg) { focus(ctx); return; }
      if (switching) return;
      const host = parallelHost();
      if (!host && !ctx.isIdle()) { ctx.ui.notify("Wait for the current turn to finish before switching chats.", "warning"); return; }
      switching = true;
      try {
        const input = arg || (action?.kind === "folder" ? await ctx.ui.input("New chat in folder (from ~)", "backend") : undefined);
        const target = input?.trim();
        if (!target && action?.kind === "folder") return;
        if (action?.kind === "resume" && readActivity().some(record => record.pid !== process.pid && record.path === action.path)) {
          ctx.ui.notify("This chat is already open in another Pi tab. Switch to that tab.", "info");
          return;
        }
        // Relative folders are from home (e.g. "backend" = ~/backend), not from the current chat's project.
        const cwd = action?.kind === "new" ? action.cwd
          : target ? resolve(HOME, target === "~" || target.startsWith("~/") ? HOME + target.slice(1) : target) : undefined;
        if (host) {
          // Parallel mode: the current chat keeps running (and keeps its draft); open the other one beside it.
          let id = action?.kind === "resume" ? host.listLive().find(live => live.sessionFile === action.path)?.id : undefined;
          if (!id && action?.kind === "resume") {
            if (!(await stat(action.path).catch(() => undefined))?.isFile()) { await sidebar?.refresh(); return; }
            id = (await host.openSavedSessionAsLive(action.path, undefined, ctx)).id;
          } else if (!id && cwd) {
            if (!(await isDir(cwd))) throw new Error(`Not a directory: ${cwd}`);
            id = (await host.createChildFromContext(ctx, cwd)).id;
          }
          switching = false; // Activation from the main chat only returns when you come back to it.
          if (id) await host.activateFromContext(ctx, id);
          return;
        }
        if (ctx.ui.getEditorText().trim() && !await ctx.ui.confirm("Switch chats?", "The unsent draft in the editor will be lost.")) return;
        if (!ctx.isIdle()) return;
        if (action?.kind === "resume") {
          if (!(await stat(action.path).catch(() => undefined))?.isFile()) { await sidebar?.refresh(); return; }
          await ctx.switchSession(action.path);
        } else if (cwd) {
          await newChat(ctx, cwd);
        }
      } catch (error) {
        ctx.ui.notify(`Project chats: ${error instanceof Error ? error.message : String(error)}`, "error");
      } finally {
        switching = false;
      }
    },
  });
}

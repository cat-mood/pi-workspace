import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS = "codex-quota";
const REFRESH_MS = 5 * 60_000;

type Window = { usedPercent?: number; windowDurationMins?: number } | null;
type Snapshot = { primary?: Window; secondary?: Window };
type RateLimits = { rateLimits?: Snapshot; rateLimitsByLimitId?: Record<string, Snapshot> };

async function readRateLimits(signal: AbortSignal): Promise<RateLimits> {
  // Use Codex's own login and official app-server RPC. Don't handle credentials ourselves.
  const server = spawn("codex", ["app-server", "--listen", "stdio://"], {
    cwd: homedir(), signal, stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: server.stdout });
  const send = (message: object) => server.stdin.write(JSON.stringify(message) + "\n");
  try {
    return await new Promise<RateLimits>((resolve, reject) => {
      server.once("error", reject);
      server.stdin.on("error", reject);
      lines.once("close", () => reject(new Error("Codex app-server stopped before returning quota")));
      lines.on("line", line => {
        try {
          const response = JSON.parse(line);
          if (response.id === 1) {
            if (!response.result) { reject(new Error("Unable to initialize Codex app-server")); return; }
            send({ method: "initialized" });
            send({ id: 2, method: "account/rateLimits/read" });
          } else if (response.id === 2) {
            if (response.result) resolve(response.result);
            else reject(new Error("Codex quota unavailable"));
          }
        } catch (error) { reject(error); }
      });
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "pi-codex-quota", version: "1.0.0" } } });
    });
  } finally {
    lines.close();
    server.stdin.end();
    server.kill();
  }
}

function quotaText(result: RateLimits) {
  const snapshot = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
  const windows = [snapshot?.primary, snapshot?.secondary];
  const remaining = (minutes: number) => {
    const used = windows.find(window => window?.windowDurationMins === minutes)?.usedPercent;
    return typeof used === "number" && Number.isFinite(used) ? `${Math.round(100 - Math.max(0, Math.min(100, used)))}%` : "—";
  };
  return `Codex left: 5h ${remaining(300)} · week ${remaining(10_080)}`;
}

export default function (pi: ExtensionAPI) {
  const lifetime = new AbortController();
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight: Promise<void> | undefined;
  let lastRead = 0;
  const refresh = (ctx: ExtensionContext) => {
    if (inFlight) return inFlight;
    lastRead = Date.now();
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]);
    inFlight = readRateLimits(signal).then(result => {
      if (!lifetime.signal.aborted) ctx.ui.setStatus(STATUS, quotaText(result));
    }).catch(error => {
      // No Codex CLI on this machine: show nothing rather than a permanent error.
      const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
      if (!lifetime.signal.aborted) ctx.ui.setStatus(STATUS, missing ? undefined : "Codex quota unavailable");
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  };
  // Pi's own footer truncates the model on narrow layouts (e.g. next to the project sidebar).
  const showModel = (ctx: ExtensionContext, model = ctx.model) =>
    ctx.ui.setStatus("active-model", `model: ${model?.name || model?.id || "none"}`);
  pi.on("model_select", (event, ctx) => { if (ctx.mode === "tui") showModel(ctx, event.model); });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    showModel(ctx);
    void refresh(ctx);
    timer = setInterval(() => { void refresh(ctx); }, REFRESH_MS).unref();
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (ctx.mode === "tui" && ctx.model?.provider === "openai-codex" && Date.now() - lastRead > 30_000) void refresh(ctx);
  });
  pi.on("session_shutdown", () => { clearInterval(timer); lifetime.abort(); });
  pi.registerCommand(STATUS, {
    description: "Refresh Codex subscription quota in the footer",
    handler: async (_args, ctx) => { if (ctx.mode === "tui") await refresh(ctx); },
  });
}

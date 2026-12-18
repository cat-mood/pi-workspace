"""End-to-end check of "unread" chats with parallel chats, using a fake slow model.

Run: python3 tests/unread.py   (needs `pi` 1.8 on PATH; temporary home, no real model calls)

A chat that finishes while you're elsewhere (another chat, or the terminal window lost focus)
gets a blue unread mark; seeing it clears the mark. Finishing in front of you leaves no mark.
"""
import errno, fcntl, json, os, pty, re, select, shutil, signal, struct, subprocess, tempfile, termios, time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
CSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)")
FAUX = """
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
// Test-only model: every answer takes 5 seconds.
export default function (pi: any) {
  const core = createFauxCore({ provider: "faux", models: [{ id: "slow", name: "Slow" }] });
  core.setResponses(Array.from({ length: 10 }, () => async () => {
    await new Promise(r => setTimeout(r, 5000));
    return fauxAssistantMessage("faux done");
  }));
  pi.registerProvider("faux", { baseUrl: "http://127.0.0.1", apiKey: "t", api: core.api, streamSimple: core.streamSimple,
    models: [{ id: "slow", name: "Slow", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }] });
}
"""


def run(home: Path):
    agent = home / ".pi" / "agent"
    for d in (home / "alpha", home / "beta", agent / "extensions", agent / "project-chats"):
        d.mkdir(parents=True)
    (agent / "extensions" / "faux.ts").write_text(FAUX)
    (agent / "settings.json").write_text('{"defaultProvider":"faux","defaultModel":"slow"}')
    (agent / "keybindings.json").write_text('{"app.session.rename":"alt+r"}')
    (agent / "project-chats" / "config.json").write_text('{"pinned":["~/alpha","~/beta"]}')
    env = {**os.environ, "HOME": str(home)}
    subprocess.run(["pi", "install", str(REPO)], env=env, check=True, capture_output=True)

    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(home / "alpha"); os.environ.update(HOME=str(home), TERM="xterm-256color")
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 120, 0, 0))
        os.execvp("pi", ["pi", "--no-approve"])
    out = bytearray()

    def pump(seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if select.select([fd], [], [], 0.1)[0]:
                try: out.extend(os.read(fd, 65536))
                except OSError as error:
                    if error.errno == errno.EIO: return
                    raise

    def wait(*texts, timeout=20):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if all(t in CSI.sub(b"", out).decode(errors="replace") for t in texts):
                out.clear(); return
            pump(0.1)
        raise AssertionError(f"missing {texts}:\n" + CSI.sub(b"", out).decode(errors="replace")[-2500:])

    def never(text, seconds):
        out.clear(); pump(seconds)
        assert text not in CSI.sub(b"", out).decode(errors="replace"), f"unexpected {text!r}"

    def click(x, y): os.write(fd, f"\x1b[<0;{x};{y}M\x1b[<0;{x};{y}m".encode())

    try:
        wait("Projects", "~/alpha", "~/beta", "slow")
        # 1. Finishes while you're in another chat -> unread; opening it -> read.
        os.write(fd, b"first\r"); wait("\u25c91 ~/alpha")
        click(30, 5)                                    # "+" on ~/beta: alpha keeps working in background
        wait("▾ ~/beta (1)", "◉1 ~/alpha")
        wait("\u25cf1 ~/alpha", "\u25cf first")         # finished in background -> blue, bold title
        click(9, 4)                                     # open the alpha chat again
        wait("faux done", "\u25be ~/alpha (1)")
        never("\u25cf1 ~/alpha", 2)
        print("1. finished in background -> unread; opened -> read")
        # 2. Finishes while the terminal window is unfocused -> unread; focus back -> read.
        os.write(fd, b"\x1b[O")                         # focus out
        os.write(fd, b"second\r"); wait("\u25c91 ~/alpha")
        wait("\u25cf1 ~/alpha", timeout=15)
        os.write(fd, b"\x1b[I")                         # focus in
        wait("\u25be ~/alpha (1)", "\u25cb first")
        never("\u25cf1 ~/alpha", 2)
        print("2. finished while window unfocused -> unread; focus back -> read")
        # 3. Finishes in front of you -> never unread.
        os.write(fd, b"third\r"); wait("\u25c91 ~/alpha")
        never("\u25cf1 ~/alpha", 9)
        print("3. finished on screen -> no unread mark")
    finally:
        try: os.kill(pid, signal.SIGTERM)
        except ProcessLookupError: pass
        os.close(fd); os.waitpid(pid, 0)


if __name__ == "__main__":
    home = Path(tempfile.mkdtemp()).resolve()
    try: run(home)
    finally: shutil.rmtree(home)
    print("OK")

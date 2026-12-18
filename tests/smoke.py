"""End-to-end check of the project sidebar in a real Pi TUI (pty).

Run: python3 tests/smoke.py   (needs `pi` 1.8 on PATH; uses a temporary home, no model calls)
"""
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import tempfile
import termios
import time

CSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
EXT = Path(__file__).resolve().parent.parent / "extensions" / "project-chats.ts"


def smoke(home):
    alpha, beta, sessions = (home / name for name in ("alpha", "beta", "sessions"))
    for path in (alpha, beta, sessions):
        path.mkdir()
    date = "2026-01-01T00:00:00.000Z"
    archived = sessions / "old.jsonl"
    archived.write_text("\n".join(map(json.dumps, [
        {"type": "session", "version": 3, "id": "old-beta", "timestamp": date, "cwd": str(beta)},
        {"type": "session_info", "id": "1", "parentId": None, "timestamp": date, "name": "old beta chat"},
    ])) + "\n")
    activity = home / "agent" / "project-chats" / "activity"
    activity.mkdir(parents=True)
    (activity.parent / "config.json").write_text(json.dumps({"pinned": ["~/alpha", "~/beta", "~/missing"]}))
    other = activity / f"{os.getpid()}-{hashlib.sha256(str(archived).encode()).hexdigest()}.json"

    def set_other_working(working, waiting=False):
        other.write_text(json.dumps({"cwd": str(beta), "path": str(archived), "working": working,
                                     "waiting": waiting, "updated": int(time.time() * 1000)}))

    set_other_working(True)
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(alpha)
        os.environ.update(HOME=str(home), TERM="xterm-256color", COLORTERM="truecolor")
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 28, 110, 0, 0))
        os.execlp("pi", "pi", "--agent-dir", str(home / "agent"), "--session-dir", str(sessions),
                  "--no-approve", "--tui-mode", "fullscreen", "-e", str(EXT),
                  "-e", str(EXT.with_name("codex-quota.ts")))

    output = bytearray()

    def wait_for(*texts, color=None):
        start = time.monotonic()
        while time.monotonic() - start < 15:
            if (color is None or color in output) and all(text.encode() in CSI.sub(b"", output) for text in texts):
                output.clear()
                return
            if select.select([fd], [], [], 0.1)[0]:
                try:
                    output.extend(os.read(fd, 65536))
                except OSError as error:
                    if error.errno == errno.EIO:
                        break
                    raise
        raise AssertionError(f"Missing {texts!r} in terminal output:\n{CSI.sub(b'', output)[-5000:].decode(errors='replace')}")

    def click(col, row):
        os.write(fd, f"\x1b[<0;{col};{row}M\x1b[<0;{col};{row}m".encode())

    try:
        wait_for("Projects", "~/alpha", "◉1 ~/beta", "New chat", "model:")
        own, = activity.glob(f"{pid}-*.json")
        assert json.loads(own.read_text())["cwd"] == str(alpha)
        click(5, 5)
        wait_for("◉ old beta chat", color=b"\x1b[38;2;39;174;96m" + "◉".encode())
        click(9, 6)
        wait_for("already open in another Pi tab")
        set_other_working(True, waiting=True)  # A question waits for you in the other tab.
        wait_for("◆ old beta chat", color=b"\x1b[38;2;241;196;15m" + "◆".encode())
        click(5, 2)  # "+ Open folder…" asks for a path: this chat now waits for you.
        wait_for("New chat in folder", "▾ ◆1 ~/alpha")
        os.write(fd, b"\x1b")
        wait_for("▾ ~/alpha (1)")
        completed = activity.with_name("completed")
        completed.mkdir()
        (completed / hashlib.sha256(str(archived).encode()).hexdigest()).touch()
        set_other_working(False)
        wait_for("● old beta chat", color=b"\x1b[38;2;65;145;255m" + "●".encode())
        other.unlink()
        click(5, 5)
        wait_for("●1 ~/beta")
        click(5, 5)
        wait_for("● old beta chat")
        click(9, 6)
        wait_for("Resumed session")
        click(30, 3)
        # Switching chats keeps ~/beta open; opening the old beta chat marked it read.
        wait_for("~/alpha (1)", "New chat", "▾ ~/beta (1)")
        click(5, 3)  # Collapse the folder of the open chat.
        wait_for("▸ ~/alpha (1)")
        created, = (path for path in sessions.glob("*.jsonl") if path != archived)
        header = json.loads(created.read_text().splitlines()[0])
        assert header["cwd"] == str(alpha), header
        os.write(fd, b"\x1b[D")  # Left from the empty editor focuses the sidebar, on the open chat.
        wait_for("→/Esc", "Enter", "▾ ~/alpha (1)", "›   ○ New chat")
        os.write(fd, b"\x1b[C")
        wait_for("← focus")
        os.write(fd, b"ab\x1b[DX")  # Left with a draft still moves the text cursor.
        wait_for("aXb")
        os.write(fd, b"\x03")
        os.write(fd, b"\x1b[98;6u")  # Kitty encoding for Ctrl+Shift+B.
        wait_for("→/Esc", "Enter")
        os.write(fd, b"\x1b")
        wait_for("← focus")
        os.write(fd, b"/project-chats\r")
        wait_for("→/Esc", "Enter")
        os.write(fd, b"\x1b")
        wait_for("← focus")
        os.write(fd, b"/reload\r")
        wait_for("Projects", "← focus", "Reloaded keybindings")
        os.write(fd, b"\x1b[D")
        wait_for("→/Esc", "Enter")
        os.write(fd, b"\x1b")
        wait_for("← focus")
        before = set(sessions.glob("*.jsonl"))
        os.write(fd, b"/project-chats beta\r")  # Relative to home, not to the current ~/alpha chat.
        wait_for("Resumed session")
        new, = set(sessions.glob("*.jsonl")) - before
        assert json.loads(new.read_text().splitlines()[0])["cwd"] == str(beta)
        assert not any(json.loads(line).get("type") == "message" for path in sessions.glob("*.jsonl")
                       for line in path.read_text().splitlines())
    finally:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        os.close(fd)
        os.waitpid(pid, 0)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="pi-project-chats-") as temporary:
        smoke(Path(temporary).resolve())
    print("OK: green working, blue unread, duplicate guard, chat switch/create, keyboard focus, reload")

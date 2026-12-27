"""What the recorder samples. Each source returns {(source, kind, slot): data}; the recorder turns
equal samples into one interval. To add a source: write a class with `every` (seconds) and
`sample()`, and add it to SOURCES."""
import json
import os
import re
import subprocess
from pathlib import Path

from .common import HOME, repo_of

HERDR = str(HOME / ".local/bin/herdr-app")
PRIVATE = re.compile(r"Private Browsing|Privater Modus", re.I)


def run_json(*command):
    try:
        out = subprocess.run(command, capture_output=True, text=True, timeout=2)
        return json.loads(out.stdout) if out.returncode == 0 else None
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None


class Window:
    every = 1

    def __init__(self, x):
        self.x = x

    def sample(self):
        app, title = self.x.active_window()
        if not app:
            return {}
        if PRIVATE.search(title):
            title = "(private window)"
        return {("window", "focus", ""): {"app": app, "title": title}}


class Locked:
    every = 5
    COMMAND = ["gdbus", "call", "--session", "--dest", "org.cinnamon.ScreenSaver", "--object-path",
               "/org/cinnamon/ScreenSaver", "--method", "org.cinnamon.ScreenSaver.GetActive"]

    def __init__(self, x):
        pass

    def sample(self):
        try:
            out = subprocess.run(self.COMMAND, capture_output=True, text=True, timeout=2).stdout
        except (OSError, subprocess.TimeoutExpired):
            return {}
        return {("system", "locked", ""): {}} if "true" in out else {}


class Herdr:
    """The selected space, tab and terminal, and the status of every agent, on screen or not."""
    every = 1

    def __init__(self, x):
        pass

    def sample(self):
        tree, status = run_json(HERDR, "ls"), run_json(HERDR, "status")
        if not tree or not status:
            return {}
        found = {}
        for space in tree.get("spaces", []):
            for tab in space.get("tabs", []):
                for terminal in tab.get("terminals", []):
                    where = {"space": space.get("name"), "tab": tab.get("name"), "tab_id": tab["id"],
                             "terminal": terminal["terminal"]}
                    if terminal.get("pane") == status.get("focused_pane"):
                        found["herdr", "focus", ""] = where
                    if terminal.get("status"):
                        found["herdr", "agent", terminal["terminal"]] = {
                            **where, "app": terminal.get("app"), "state": terminal["status"]}
        return found


class ClaudeSessions:
    """Which Claude session runs in which herdr terminal, on the host and in claude-neocargo.
    Containers have their own process ids, so a session file is matched by the id the process has
    inside its namespace, plus the namespace itself."""
    every = 5

    def __init__(self, x, dirs=None):
        from .common import config
        self.dirs = {k: Path(v).expanduser() for k, v in (dirs or config()["claude_dirs"]).items()}

    @staticmethod
    def processes():
        for proc in Path("/proc").iterdir():
            if not proc.name.isdigit():
                continue
            try:
                if (proc / "comm").read_text().strip() not in ("claude", "node"):
                    continue
                env = (proc / "environ").read_bytes().split(b"\0")
                terminal = next((e[15:].decode() for e in env if e.startswith(b"HC_TERMINAL_ID=")), None)
                inner = re.search(r"^NSpid:.*?(\d+)$", (proc / "status").read_text(), re.M).group(1)
                yield inner, os.readlink(proc / "ns/pid"), terminal
            except (OSError, AttributeError):
                continue

    def sample(self):
        found = {}
        for pid, namespace, terminal in self.processes():
            for origin, folder in self.dirs.items():
                try:
                    info = json.loads((folder / "sessions" / f"{pid}.json").read_text())
                except (OSError, ValueError):
                    continue
                if not info.get("pidDomain", "").endswith(namespace):
                    continue
                found["claude", "session", info["sessionId"]] = {
                    "session": info["sessionId"], "origin": origin, "terminal": terminal,
                    "cwd": info.get("cwd"), "repo": repo_of(info.get("cwd")), "status": info.get("status")}
        return found


SOURCES = [Window, Locked, Herdr, ClaudeSessions]

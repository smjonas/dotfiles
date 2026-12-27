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
HC = str(HOME / ".local/bin/hc")
HERDR_DOCS = HOME / ".local/state/herdr-core/default/docs.json"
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


def mods_by_pane(node):
    """{pane id: mod name} for the panes in herdr-core's saved tabs that show a mod."""
    found = {}
    if isinstance(node, dict):
        content = node.get("content")
        if isinstance(content, dict) and content.get("mod") and node.get("id"):
            found[node["id"]] = content["mod"]
        for value in node.values():
            found.update(mods_by_pane(value))
    elif isinstance(node, list):
        for value in node:
            found.update(mods_by_pane(value))
    return found


class Herdr:
    """The selected space, tab and terminal, what runs in it, and the status of every agent, on
    screen or not. `program` is a name like nvim or zsh, never its arguments (they can hold
    secrets), or herdr:<mod> for a tab like Review."""
    every = 1

    def __init__(self, x, docs=HERDR_DOCS):
        self.docs, self.read_at, self.mods = docs, None, {}

    def mod(self, pane, tab):
        """No command says which mod a pane shows, only herdr-core's own file; else the tab's name."""
        try:
            changed = self.docs.stat().st_mtime_ns
            if changed != self.read_at:
                self.mods, self.read_at = mods_by_pane(json.loads(self.docs.read_text())), changed
        except (OSError, ValueError):
            self.mods = {}
        return f"herdr:{self.mods.get(pane) or (tab.get('name') or 'mod').lower()}"

    @staticmethod
    def program(terminal):
        if terminal.get("app"):
            return terminal["app"]
        info = run_json(HC, "get", terminal["terminal"], "--json") or {}
        return (info.get("foreground") or {}).get("name")

    def sample(self):
        tree, status = run_json(HERDR, "ls"), run_json(HERDR, "status")
        if not tree or not status:
            return {}
        found, focused = {}, status.get("focused_pane")
        for space in tree.get("spaces", []):
            for tab in space.get("tabs", []):
                if focused and tab["id"] == status.get("tab"):  # a terminal below replaces this
                    found["herdr", "focus", ""] = {
                        "space": space.get("name"), "tab": tab.get("name"), "tab_id": tab["id"],
                        "terminal": None, "program": self.mod(focused, tab)}
                for terminal in tab.get("terminals", []):
                    where = {"space": space.get("name"), "tab": tab.get("name"), "tab_id": tab["id"],
                             "terminal": terminal["terminal"]}
                    if focused and terminal.get("pane") == focused:
                        found["herdr", "focus", ""] = {**where, "program": self.program(terminal)}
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

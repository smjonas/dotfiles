"""Paths, config, database schema. Times are integer milliseconds since the epoch, everywhere."""
import json
import os
import re
import sqlite3
import time
import zlib
from pathlib import Path

HOME = Path.home()
CONFIG = Path(os.environ.get("ACTIVITY_CONFIG", HOME / ".config/activity-tracker/config.json"))
DATA = Path(os.environ.get("ACTIVITY_DATA", HOME / ".local/share/activity-tracker"))
PAUSE = DATA / "paused"

SCHEMA = """
-- Raw facts. Only the recorder and the importers write here; nothing in it depends on config.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,            -- system, window, input, herdr, claude
  kind TEXT NOT NULL,
  start INTEGER NOT NULL,
  end INTEGER NOT NULL,
  data TEXT NOT NULL,              -- JSON, see README
  key TEXT UNIQUE                  -- set for imported events, so importing twice changes nothing
);
CREATE INDEX IF NOT EXISTS events_kind ON events(source, kind, start);
CREATE INDEX IF NOT EXISTS events_end ON events(end);
CREATE TABLE IF NOT EXISTS sessions (
  session TEXT PRIMARY KEY, origin TEXT, title TEXT, cwd TEXT, repo TEXT, branch TEXT);
CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, offset INTEGER NOT NULL);

-- Derived by timeline.py from the tables above plus config.json; safe to drop and rebuild.
CREATE TABLE IF NOT EXISTS segments (
  start INTEGER NOT NULL, end INTEGER NOT NULL, day TEXT NOT NULL,
  presence TEXT NOT NULL,          -- active, quiet, away, locked
  app TEXT, title TEXT, url TEXT, host TEXT, category TEXT,
  space TEXT, tab TEXT, terminal TEXT, program TEXT, agent_state TEXT,
  session TEXT, origin TEXT, repo TEXT,
  keys INTEGER NOT NULL, clicks INTEGER NOT NULL, scrolls INTEGER NOT NULL, scroll_ms INTEGER NOT NULL, moved_px INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS segments_start ON segments(start);
CREATE INDEX IF NOT EXISTS segments_day ON segments(day);
CREATE TABLE IF NOT EXISTS waits (
  day TEXT NOT NULL, kind TEXT NOT NULL,       -- finished (a turn ended), blocked (permission or question)
  session TEXT, origin TEXT, repo TEXT,
  since INTEGER NOT NULL, seen INTEGER, answered INTEGER NOT NULL,
  tracked INTEGER NOT NULL,                    -- 1 if the recorder ran the whole time
  here_ms INTEGER, elsewhere_ms INTEGER, away_ms INTEGER, elsewhere_top TEXT);
CREATE INDEX IF NOT EXISTS waits_day ON waits(day);
CREATE TABLE IF NOT EXISTS built (day TEXT PRIMARY KEY, version INTEGER NOT NULL);  -- see timeline.stale_days
"""


def now_ms():
    return time.time_ns() // 1_000_000


def config():
    return json.loads(CONFIG.read_text())


def columns(db, schema=""):
    db.executescript(schema)
    return [r[1] for r in db.execute("PRAGMA table_info(segments)")]


def connect():
    DATA.mkdir(parents=True, exist_ok=True)
    DATA.chmod(0o700)
    path = DATA / "activity.db"
    if not path.exists():
        path.touch(0o600)
    db = sqlite3.connect(path, timeout=20, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=NORMAL")
    if columns(db) not in ([], columns(sqlite3.connect(":memory:"), SCHEMA)):
        db.executescript("BEGIN IMMEDIATE; DROP TABLE segments; DELETE FROM built; COMMIT;")  # derived: comes back
    db.executescript(SCHEMA)
    views = (Path(__file__).parent / "views.sql").read_text()
    version = zlib.crc32(views.encode()) & 0x7FFFFFFF
    if db.execute("PRAGMA user_version").fetchone()[0] != version:
        # In one transaction, so a dashboard reading meanwhile never finds a view missing.
        db.executescript(f"BEGIN IMMEDIATE; {views}; PRAGMA user_version={version}; COMMIT;")
    return db


def connect_readonly():
    db = sqlite3.connect(f"file:{DATA / 'activity.db'}?mode=ro", uri=True, timeout=20)
    db.row_factory = sqlite3.Row
    return db


def dumps(data):
    return json.dumps(data, ensure_ascii=False, sort_keys=True)


def repo_of(cwd):
    """The repo's folder name; a worktree in <repo>/.claude/worktrees/<name> counts as its repo."""
    if not cwd:
        return None
    path = re.split(r"/\.claude/worktrees/", cwd)[0].rstrip("/")
    match = re.search(r"/Desktop/NeoCargo/([^/]+)", path)
    return match.group(1) if match else (os.path.basename(path) or None)

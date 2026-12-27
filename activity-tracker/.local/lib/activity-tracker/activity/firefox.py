"""Adds the URL to Firefox window events, by looking the page title up in Firefox's local history.

Firefox keeps its history database locked, so this reads a short-lived private copy in memory
(/run/user). Two pages can share a title: the most recently visited one wins, and `url_choices`
says how many there were. Private windows aren't in the history and their titles aren't recorded."""
import json
import os
import re
import shutil
import sqlite3
import tempfile
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .common import HOME, config, dumps, now_ms

SUFFIX = re.compile(r" [—-] Mozilla Firefox$")
WEEK_US = 7 * 86400 * 1_000_000
GIVE_UP_MS = 15 * 60_000


def redact(url, pattern):
    """Blanks the values of query and fragment parameters that hold credentials."""
    parts = urlsplit(url)

    def clean(text):
        pairs = parse_qsl(text, keep_blank_values=True)
        if not any(re.search(pattern, k) for k, _ in pairs):
            return text
        return urlencode([(k, "REDACTED" if re.search(pattern, k) else v) for k, v in pairs])

    host = parts.netloc.rsplit("@", 1)[-1]  # never keep user:password@
    return urlunsplit((parts.scheme, host, parts.path, clean(parts.query), clean(parts.fragment)))


def lookup(history, title, until_ms):
    rows = history.execute(
        "SELECT p.url, max(v.visit_date) AS at FROM moz_places p JOIN moz_historyvisits v ON v.place_id=p.id "
        "WHERE p.title=? AND v.visit_date BETWEEN ? AND ? GROUP BY p.id ORDER BY at DESC",
        (title, until_ms * 1000 - WEEK_US, until_ms * 1000 + 5_000_000)).fetchall()
    return (rows[0][0], len({r[0].split("#")[0] for r in rows})) if rows else (None, 0)


def run(db):
    rows = db.execute("SELECT id, end, data FROM events WHERE source='window' AND kind='focus' AND end>? "
                      "AND json_extract(data,'$.app')='firefox' AND json_extract(data,'$.url_choices') IS NULL",
                      (now_ms() - 7 * 86_400_000,)).fetchall()
    places = max((HOME / ".mozilla/firefox").glob("*/places.sqlite"), key=lambda p: p.stat().st_mtime, default=None)
    if not rows or not places:
        return
    pattern = config()["redact_params"]
    folder = Path(tempfile.mkdtemp(prefix="activity-", dir=os.environ.get("XDG_RUNTIME_DIR")))
    try:
        copy = folder / "places.sqlite"
        shutil.copyfile(places, copy)
        wal = Path(f"{places}-wal")
        if wal.exists():
            shutil.copyfile(wal, f"{copy}-wal")
        history = sqlite3.connect(copy)
        for row in rows:
            data = json.loads(row["data"])
            url, choices = lookup(history, SUFFIX.sub("", data["title"]), row["end"])
            if url:
                data.update(url=redact(url, pattern), url_choices=choices)
            elif now_ms() - row["end"] > GIVE_UP_MS:
                data["url_choices"] = 0
            else:
                continue
            db.execute("UPDATE events SET data=? WHERE id=?", (dumps(data), row["id"]))
        history.close()
    except sqlite3.DatabaseError:
        pass  # copied while Firefox was writing; the next refresh tries again
    finally:
        shutil.rmtree(folder, ignore_errors=True)

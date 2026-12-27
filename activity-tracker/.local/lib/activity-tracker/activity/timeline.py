"""Derives `segments` (what was in front of you, and were you there) and `waits` (how long an agent
waited for you) for whole days. Everything here can be recomputed from `events` at any time."""
import json
import re
import zlib
from bisect import bisect_right
from collections import Counter
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit

from .common import CONFIG, config

COUNTS = ("keys", "clicks", "scrolls", "scroll_ms", "moved_px")
MAX_WAIT_MS = 12 * 3_600_000


def day_bounds(day):
    start = datetime.strptime(day, "%Y-%m-%d")
    return tuple(int(d.timestamp() * 1000) for d in (start, start + timedelta(days=1)))


def load(db, source, kind, start, end):
    rows = db.execute("SELECT start,end,data FROM events WHERE source=? AND kind=? AND end>=? AND start<? ORDER BY start",
                      (source, kind, start, end))
    return [(r["start"], r["end"], json.loads(r["data"])) for r in rows]


class Track:
    """Intervals of one kind; `at(t)` is the data of the latest one covering t."""

    def __init__(self, intervals):
        self.items = intervals
        self.starts = [i[0] for i in intervals]

    def at(self, t):
        i = bisect_right(self.starts, t) - 1
        return self.items[i][2] if i >= 0 and self.items[i][1] > t else None

    def edges(self):
        return [edge for i in self.items for edge in i[:2]]


def by_slot(intervals, name):
    slots = {}
    for item in intervals:
        slots.setdefault(item[2].get(name), []).append(item)
    return {slot: Track(items) for slot, items in slots.items()}


def presence_track(inputs, end, conf):
    """active: input at most `active_gap_seconds` apart. quiet: a longer gap, maybe reading.
    away: a gap over `away_after_seconds`, except in front of something in `passive_ok`."""
    active, away = conf["active_gap_seconds"] * 1000, conf["away_after_seconds"] * 1000
    out = []
    for i, (start, stop, _) in enumerate(inputs):
        following = inputs[i + 1][0] if i + 1 < len(inputs) else end
        gap = following - stop
        if gap <= active:
            out.append((start, following, "active"))
        else:
            out.append((start, stop + 1, "active"))
            out.append((stop + 1, following, "quiet" if gap <= away else "away"))
    return Track(out)


SHELLS = ("zsh", "bash", "sh", "fish")


def place_name(segment):
    """What to call where you were: the site, the session's repo, or the program."""
    if segment["host"] or segment["session"]:
        return segment["host"] or segment["repo"]
    program = segment["program"]
    if not program:
        return "terminal" if segment["app"] == "herdr-app" else segment["app"]
    if program.startswith("herdr:"):
        return f"{program[6:]} tab"
    return "shell" if program in SHELLS else program


def categorize(rules, app, title, url, host, session, program=None):
    values = {"app": app, "title": title, "url": url, "host": host, "program": program}
    for rule in rules:
        if rule.get("has_session") and not session:
            continue
        if all(re.search(p, values[k] or "", re.I) for k, p in rule.items() if k in values and p):
            return rule["category"]
    return "other"


def segments(db, start, end, conf):
    before = start - conf["away_after_seconds"] * 1000
    running = Track(load(db, "system", "running", start, end))
    locked = Track(load(db, "system", "locked", start, end))
    window = Track(load(db, "window", "focus", start, end))
    herdr = Track(load(db, "herdr", "focus", start, end))
    agents = by_slot(load(db, "herdr", "agent", start, end), "terminal")
    sessions = by_slot(load(db, "claude", "session", start, end), "terminal")
    inputs = load(db, "input", "counts", before, end)
    last = max([i[1] for i in running.items], default=start)
    presence = presence_track(inputs, min(end, last), conf)
    edges = {start, end}
    for track in [running, locked, window, herdr, presence, *agents.values(), *sessions.values()]:
        edges.update(e for e in track.edges() if start < e < end)
    edges, out = sorted(edges), []
    for a, b in zip(edges, edges[1:]):
        if running.at(a) is None:
            continue
        front, place = window.at(a) or {}, {}
        app, title, url = front.get("app"), front.get("title"), front.get("url")
        host = urlsplit(url).hostname if url else None
        agent = session = None
        if app == "herdr-app":
            place = herdr.at(a) or {}
            terminal = place.get("terminal")
            agent = (agents[terminal].at(a) if terminal in agents else None) or {}
            session = (sessions[terminal].at(a) if terminal in sessions else None) or {}
        there = "locked" if locked.at(a) is not None else presence.at(a) or "away"
        if there == "away" and any(re.search(p, f"{url} {title}", re.I) for p in conf["passive_ok"]):
            there = "quiet"
        row = {"presence": there, "app": app, "title": title, "url": url, "host": host,
               "category": None, "space": place.get("space"), "tab": place.get("tab"),
               "terminal": place.get("terminal"), "program": place.get("program"), "agent_state": (agent or {}).get("state"),
               **{k: (session or {}).get(k) for k in ("session", "origin", "repo")}}
        row["category"] = categorize(conf["categories"], app, title, url, host, row["session"], row["program"])
        if out and out[-1]["end"] == a and all(out[-1][k] == v for k, v in row.items()):
            out[-1]["end"] = b
        else:
            out.append({"start": a, "end": b, **row, **dict.fromkeys(COUNTS, 0)})
    starts = [s["start"] for s in out]
    for at, _, data in inputs:
        i = bisect_right(starts, at) - 1
        if at >= start and i >= 0 and out[i]["end"] > at:
            for k in COUNTS:
                out[i][k] += data.get(k, 0)
    return out


def spent(timeline, session, since, until):
    """How the time between `since` and `until` was spent, and when the session was first looked at."""
    here = elsewhere = away = covered = 0
    seen, places = None, Counter()
    for s in timeline:
        a, b = max(s["start"], since), min(s["end"], until)
        if a >= b:
            continue
        covered += b - a
        if s["presence"] in ("away", "locked"):
            away += b - a
        elif s["session"] == session:
            here += b - a
            seen = a if seen is None else seen
        else:
            elsewhere += b - a
            places[f"session {s['repo']}" if s["session"] else place_name(s)] += b - a
    tracked = covered >= (until - since) * 0.95
    top = places.most_common(1)[0][0] if places else None
    return (seen, tracked, here, elsewhere, away, top) if tracked else (None, False, None, None, None, None)


def waits(db, timeline, start, end):
    """A finished turn waits until your next prompt in that session, unless the agent went on by itself."""
    found = []
    prompts, turns = {}, load(db, "claude", "turn", start, end)
    for at, _, data in load(db, "claude", "prompt", start, end + MAX_WAIT_MS):
        prompts.setdefault(data["session"], []).append((at, data["human"]))
    for _, finished, data in turns:
        following = next((p for p in prompts.get(data["session"], []) if p[0] >= finished), None)
        if start <= finished < end and following and following[1] and following[0] - finished <= MAX_WAIT_MS:
            found.append(("finished", data, finished, following[0]))
    owners = by_slot(load(db, "claude", "session", start, end), "terminal")
    for since, until, data in load(db, "herdr", "agent", start, end):
        if data["state"] == "blocked" and since >= start and until > since and data["terminal"] in owners:
            owner = owners[data["terminal"]].at(since)
            if owner:
                found.append(("blocked", owner, since, until))
    return [(kind, d["session"], d["origin"], d["repo"], since, until, *spent(timeline, d["session"], since, until))
            for kind, d, since, until in found]


def version():
    """Changes with the settings and with this file, which are what the derived tables depend on."""
    return zlib.crc32(CONFIG.read_bytes() + Path(__file__).read_bytes())


def stale_days(db):
    """Days with events that were never derived, or with other settings."""
    return [r[0] for r in db.execute(
        "SELECT DISTINCT date(start/1000,'unixepoch','localtime') AS day FROM events "
        "WHERE day NOT IN (SELECT day FROM built WHERE version=?) ORDER BY day", (version(),))]


def rebuild(db, days):
    conf, current = config(), version()
    for day in days:
        start, end = day_bounds(day)
        rows = segments(db, start, end, conf)
        waiting = waits(db, rows, start, end)
        db.execute("BEGIN IMMEDIATE")
        db.execute("DELETE FROM segments WHERE day=?", (day,))
        db.execute("DELETE FROM waits WHERE day=?", (day,))
        for r in rows:
            r["day"] = day
            db.execute(f"INSERT INTO segments({','.join(r)}) VALUES({','.join('?' * len(r))})", list(r.values()))
        for kind, session, origin, repo, since, until, seen, tracked, here, elsewhere, away, top in waiting:
            db.execute("INSERT INTO waits VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       (day, kind, session, origin, repo, since, seen, until, tracked, here, elsewhere, away, top))
        db.execute("INSERT OR REPLACE INTO built VALUES(?,?)", (day, current))
        db.execute("COMMIT")

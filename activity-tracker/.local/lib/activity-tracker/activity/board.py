"""Data for drawing a day or a stretch of days: `activity board`. Only reads the database.
Intervals are [start, end, …] in milliseconds."""
import json
import statistics
from collections import Counter
from datetime import datetime, timedelta

from .common import config, now_ms
from .timeline import day_bounds, load, place_name

HOUR = 3_600_000
BIN = 5 * 60_000
LIVE_MS = 30_000


def merge(rows, gap=0):
    """`rows`: [start, end, *what], sorted. Joins neighbours that are equal and at most `gap` apart."""
    out = []
    for row in rows:
        if out and row[2:] == out[-1][2:] and row[0] - out[-1][1] <= gap:
            out[-1][1] = max(out[-1][1], row[1])
        else:
            out.append(list(row))
    return out


def sampled(rows, step):
    """What took up most of each `step`, for when single intervals are too small to draw."""
    steps = {}
    for start, end, *what in rows:
        at = start - start % step
        while at < end:
            steps.setdefault(at, Counter())[tuple(what)] += min(end, at + step) - max(start, at)
            at += step
    return merge([[at, at + step, *spent.most_common(1)[0][0]]
                  for at, spent in sorted(steps.items()) if sum(spent.values()) >= step / 2])


def focus(segments):
    return merge([[s["start"], s["end"], s["presence"], s["category"], place_name(s)]
                  for s in segments if s["presence"] in ("active", "quiet")])


def sessions(db, start, end, now):
    """Per session: when it worked, when it waited for you, and when you had it in front of you."""
    found = {}

    def of(session, data):
        return found.setdefault(session, {
            "session": session, "origin": data["origin"], "repo": data["repo"], "title": None, "terminal": None,
            "prompts": 0, "turns": [], "waits": [], "here": []})

    for a, b, d in load(db, "claude", "turn", start, end):
        of(d["session"], d)["turns"].append([max(a, start), min(b, end)])
    for a, _, d in load(db, "claude", "prompt", start, end):
        if d["human"] and a >= start:
            of(d["session"], d)["prompts"] += 1
    for a, b, d in load(db, "claude", "session", start, end):
        if d["session"] in found or d["status"] == "busy":
            row = of(d["session"], d)
            if now - b < LIVE_MS:
                row["terminal"] = d["terminal"]
                done = row["turns"][-1][1] if row["turns"] else 0
                if d["status"] == "busy" and b > done:
                    row["turns"].append([max(a, done), b])  # still running, so not in the transcript yet
    for w in db.execute("SELECT * FROM waits WHERE since>=? AND since<? ORDER BY since", (start, end)):
        if w["session"] in found:
            found[w["session"]]["waits"].append([w["since"], w["answered"], w["seen"], w["kind"], w["elsewhere_top"]])
    for s in db.execute("SELECT start, end, session FROM segments WHERE start>=? AND start<? AND session IS NOT NULL "
                        "AND presence IN ('active','quiet') ORDER BY start", (start, end)):
        if s["session"] in found:
            found[s["session"]]["here"].append([s["start"], s["end"]])
    titles = dict(db.execute("SELECT session, title FROM sessions").fetchall())
    for row in found.values():
        row["title"] = titles.get(row["session"])
        row["here"] = merge(row["here"], 10_000)
        row["agent_ms"] = sum(b - a for a, b in row["turns"])
    shown = [row for row in found.values() if row["turns"] or row["here"]]
    return sorted(shown, key=lambda r: min([t[0] for t in r["turns"]], default=end))


def wait_summary(waits):
    seen = [w for w in waits if w[2]]
    unseen = [w[2] - w[0] for w in seen if w[2] - w[0] > 2000]  # else it was in front of you already
    median = lambda values: round(statistics.median(values)) if values else None  # noqa: E731
    return {"count": len(waits), "median": median([w[1] - w[0] for w in waits]),
            "seen": len(seen), "unseen": len(unseen), "median_unseen": median(unseen),
             "median_seen": median([w[1] - w[2] for w in seen])}


def input_bins(segments):
    bins = {}
    for s in segments:
        row = bins.setdefault(s["start"] - s["start"] % BIN, [0, 0, 0, 0])
        for i, name in enumerate(("keys", "clicks", "scrolls", "scroll_ms")):
            row[i] += s[name]
    return [[at, *row] for at, row in sorted(bins.items()) if any(row)]


def day_board(db, day):
    start, end = day_bounds(day)
    now, conf = now_ms(), config()
    segments = [dict(r) for r in db.execute("SELECT * FROM segments WHERE day=? ORDER BY start", (day,))]
    rows = sessions(db, start, end, now)
    marks = [t for r in rows for turn in r["turns"] for t in turn] + [
        t for s in segments if s["presence"] == "active" for t in (s["start"], s["end"])]
    first, last = max(start, min(marks, default=start + 9 * HOUR)), min(end, max(marks, default=start + 17 * HOUR))
    # Whole hours, and at least four of them, so a day that just started isn't stretched.
    first = start + (first - start) // HOUR * HOUR
    last = min(end, start + -(-(last - start) // HOUR) * HOUR)
    first, last = (first, max(last, first + 4 * HOUR)) if first + 4 * HOUR <= end else (min(first, end - 4 * HOUR), end)
    active = [s for s in segments if s["presence"] == "active"]
    categories, sites = Counter(), {}
    for s in active:
        categories[s["category"]] += s["end"] - s["start"]
    for s in segments:
        if not s["session"] and s["app"] and s["presence"] in ("active", "quiet"):
            name = place_name(s)
            site = sites.setdefault(name, {"name": name, "category": s["category"], "active": 0, "quiet": 0, "scroll_ms": 0, "keys": 0})
            site[s["presence"]] += s["end"] - s["start"]
            site["scroll_ms"] += s["scroll_ms"]
            site["keys"] += s["keys"]
    places = [(s["app"], s["host"], s["session"]) for s in active]
    active_ms = sum(categories.values())
    waits = [w for r in rows for w in r["waits"] if w[3] == "finished"]
    return {
        "day": day, "now": now, "from": first, "to": last, "colored": conf["colored"],
        "recorded": bool(segments), "active": active_ms,
        "quiet": sum(s["end"] - s["start"] for s in segments if s["presence"] == "quiet"),
        "agents": sum(r["agent_ms"] for r in rows), "prompts": sum(r["prompts"] for r in rows),
        "switches": round(sum(a != b for a, b in zip(places, places[1:])) / (active_ms / HOUR)) if active_ms > HOUR / 4 else None,
        "waits": wait_summary(waits),
        "focus": focus(segments), "input": input_bins(segments), "bin": BIN,
        "categories": categories.most_common(), "sessions": rows,
        "places": sorted(sites.values(), key=lambda s: -s["active"])[:10],
    }


def history_board(db, days):
    today, out = datetime.now(), []
    for back in range(days):
        day = (today - timedelta(days=back)).strftime("%Y-%m-%d")
        start, end = day_bounds(day)
        segments = [dict(r) for r in db.execute("SELECT * FROM segments WHERE day=? ORDER BY start", (day,))]
        turns = sorted([max(a, start), min(b, end)] for a, b, _ in load(db, "claude", "turn", start, end))
        waits = [[w["since"], w["answered"], w["seen"]] for w in db.execute(
            "SELECT since, answered, seen FROM waits WHERE day=? AND kind='finished'", (day,))]
        prompts = [json.dumps(d["session"]) for a, _, d in load(db, "claude", "prompt", start, end) if d["human"] and a >= start]
        out.append({"day": day, "start": start, "end": end, "recorded": bool(segments),
                    "active": sum(s["end"] - s["start"] for s in segments if s["presence"] == "active"),
                    "agents": sum(b - a for a, b in turns), "prompts": len(prompts), "sessions": len(set(prompts)),
                    "wait": wait_summary(waits)["median"],
                    "focus": sampled([r[:4] for r in focus(segments)], 2 * 60_000), "turns": merge(turns, 60_000)})
    return {"now": now_ms(), "colored": config()["colored"], "days": out}

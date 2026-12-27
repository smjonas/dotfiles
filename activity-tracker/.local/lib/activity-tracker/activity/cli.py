"""activity: record and analyse what happens on this machine. Everything stays in one local database.

  activity day [DATE] [--json]   what a day looked like (DATE: today, yesterday or 2026-12-28)
  activity board [DATE | DAYS]   the same as drawable JSON: one day, or the last DAYS days (herdr's Activity tab)
  activity status                is it recording, and what came in last
  activity sql "SELECT …"        query the database read-only (tables and views: see README) [--json]
  activity pause | resume        stop and continue recording
  activity forget FROM TO        delete what was recorded between two times ("2026-12-28 14:00")
  activity rebuild               recompute every day now (happens by itself after changing config.json)
  activity refresh, record       what the service runs
"""
import argparse
import json
import statistics
import sys
from datetime import datetime, timedelta

from . import board, claude_logs, firefox, timeline
from .common import DATA, PAUSE, connect, connect_readonly, now_ms


def day_name(text):
    today = datetime.now()
    known = {"today": today, "yesterday": today - timedelta(days=1)}
    return (known.get(text) or datetime.strptime(text, "%Y-%m-%d")).strftime("%Y-%m-%d")


def refresh(db):
    claude_logs.run(db)
    firefox.run(db)
    timeline.rebuild(db, sorted({*timeline.stale_days(db), day_name("yesterday"), day_name("today")}))


def all_days(db):
    return [r[0] for r in db.execute(
        "SELECT DISTINCT date(start/1000,'unixepoch','localtime') FROM events ORDER BY 1")]


def summary(db, day):
    def rows(sql):
        return [dict(r) for r in db.execute(sql, (day,))]

    waits = rows("SELECT * FROM waits WHERE day=?")
    active = rows("SELECT app, category, host, session, end-start AS ms FROM segments WHERE day=? AND presence='active' ORDER BY start")
    places = [(s["app"], s["host"], s["session"]) for s in active]
    hours = sum(s["ms"] for s in active) / 3_600_000

    def wait_stats(kind):
        found = [w for w in waits if w["kind"] == kind]
        seen = [w for w in found if w["seen"]]
        median = lambda values: round(statistics.median(values) / 1000) if values else None  # noqa: E731
        return {"count": len(found), "median_s": median([w["answered"] - w["since"] for w in found]),
                "median_until_seen_s": median([w["seen"] - w["since"] for w in seen]),
                "median_seen_to_answer_s": median([w["answered"] - w["seen"] for w in seen]),
                "tracked": sum(w["tracked"] for w in found),
                "elsewhere_min": round(sum(w["elsewhere_ms"] or 0 for w in found) / 60_000, 1)}

    return {
        "day": day,
        "total": (rows("SELECT * FROM v_days WHERE day=?") or [None])[0],
        "switches_per_active_hour": round(sum(a != b for a, b in zip(places, places[1:])) / hours, 1) if hours > 0.1 else None,
        "categories": rows("SELECT category, minutes FROM v_categories WHERE day=? ORDER BY minutes DESC"),
        "sites": rows("SELECT host, active_min, quiet_min, scrolling_s, keys, clicks FROM v_sites WHERE day=? ORDER BY active_min DESC LIMIT 12"),
        "programs": rows("SELECT program, active_min, quiet_min, keys FROM v_programs WHERE day=? ORDER BY active_min DESC LIMIT 12"),
        "sessions": rows("SELECT session, origin, repo, title, active_min, quiet_min FROM v_sessions WHERE day=? ORDER BY active_min DESC LIMIT 12"),
        "claude": rows("SELECT origin, count(*) AS sessions, sum(prompts) AS prompts, sum(turns) AS turns, round(sum(agent_min),1) AS agent_min, "
                       "sum(interrupts) AS interrupts, sum(rejected) AS rejected, sum(questions) AS questions FROM v_claude WHERE day=? GROUP BY origin"),
        "waits": {kind: wait_stats(kind) for kind in ("finished", "blocked")},
    }


def table(rows):
    if not rows:
        return "  nothing\n"
    cells = [list(rows[0])] + [["" if v is None else str(v)[:60] for v in r.values()] for r in rows]
    widths = [max(len(row[i]) for row in cells) for i in range(len(cells[0]))]
    return "".join("  " + "  ".join(c.ljust(w) for c, w in zip(row, widths)).rstrip() + "\n" for row in cells)


def print_day(s):
    print(f"{s['day']}\n")
    print(table([s["total"]] if s["total"] else []))
    if s["switches_per_active_hour"] is not None:
        print(f"  {s['switches_per_active_hour']} switches between app, site or session per active hour\n")
    for name in ("categories", "sites", "programs", "sessions", "claude"):
        print(f"{name}\n{table(s[name])}")
    print("agents waiting for you\n" + table([{"kind": k, **v} for k, v in s["waits"].items()]))


def status(db):
    age = lambda ms: f"{(now_ms() - ms) / 1000:.0f} s ago"  # noqa: E731
    last = db.execute("SELECT max(end) FROM events WHERE source='system' AND kind='running'").fetchone()[0]
    state = "paused" if PAUSE.exists() else "recording" if last and now_ms() - last < 30_000 else "not running"
    print(f"{state}; database {DATA / 'activity.db'}, {(DATA / 'activity.db').stat().st_size / 1e6:.1f} MB\n")
    print(table([{"source": r[0], "kind": r[1], "events": r[2], "last": age(r[3])} for r in db.execute(
        "SELECT source, kind, count(*), max(end) FROM events GROUP BY 1, 2 ORDER BY 1, 2")]))


def main():
    parser = argparse.ArgumentParser(prog="activity", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["day", "status", "sql", "pause", "resume", "forget", "rebuild", "board", "refresh", "record"])
    parser.add_argument("args", nargs="*")
    parser.add_argument("--json", action="store_true")
    options = parser.parse_args()
    command, args = options.command, options.args
    if command == "record":
        from . import recorder
        return recorder.run()
    if command == "board":
        what = args[0] if args else "today"
        db = connect_readonly()
        result = board.history_board(db, int(what)) if what.isdigit() else board.day_board(db, day_name(what))
        print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
        return 0
    db = connect()
    if command == "refresh":
        refresh(db)
    elif command == "rebuild":
        timeline.rebuild(db, all_days(db))
    elif command == "day":
        refresh(db)
        result = summary(db, day_name(args[0] if args else "today"))
        print(json.dumps(result, ensure_ascii=False, indent=2)) if options.json else print_day(result)
    elif command == "status":
        status(db)
    elif command == "sql":
        rows = [dict(r) for r in connect_readonly().execute(args[0])]
        print(json.dumps(rows, ensure_ascii=False, indent=2) if options.json else table(rows), end="")
    elif command == "pause":
        PAUSE.touch()
    elif command == "resume":
        PAUSE.unlink(missing_ok=True)
    elif command == "forget":
        start, end = (int(datetime.fromisoformat(a).timestamp() * 1000) for a in args)
        gone = db.execute("DELETE FROM events WHERE source!='claude' AND end>=? AND start<=?", (start, end)).rowcount
        timeline.rebuild(db, all_days(db))
        db.execute("VACUUM")
        print(f"deleted {gone} events (Claude's own logs stay)")
    return 0

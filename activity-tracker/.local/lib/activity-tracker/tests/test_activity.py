import json
import os
import sqlite3
import struct
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT))
os.environ["ACTIVITY_CONFIG"] = str(ROOT.parents[2] / ".config/activity-tracker/config.json")

from activity import board, claude_logs, common, firefox, recorder, sources, timeline, x11  # noqa: E402

DAY = "2026-12-01"
T0 = timeline.day_bounds(DAY)[0] + 9 * 3_600_000
S = 1000


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.setattr(common, "DATA", tmp_path / "data")
    return common.connect()


def put(db, source, kind, start, end, **data):
    db.execute("INSERT INTO events(source,kind,start,end,data) VALUES(?,?,?,?,?)",
               (source, kind, T0 + start * S, T0 + end * S, json.dumps(data)))


def rows(db, sql):
    return [dict(r) for r in db.execute(sql)]


def desk(db, until=1000):
    """Agent finishes at 100 while Firefox is in front; you scroll, look at 200, answer at 230."""
    put(db, "system", "running", 0, until)
    put(db, "herdr", "focus", 0, until, terminal="t1", space="Dev", tab="1")
    put(db, "claude", "session", 0, until, session="s1", origin="container", repo="r", terminal="t1")
    put(db, "window", "focus", 0, 50, app="herdr-app", title="Herdr")
    put(db, "window", "focus", 50, 200, app="firefox", title="x", url="https://gitlab.com/a/-/merge_requests/1?x=1")
    put(db, "window", "focus", 200, until, app="herdr-app", title="Herdr")
    put(db, "input", "counts", 0, 9, keys=5)
    put(db, "input", "counts", 60, 69, scrolls=7, scroll_ms=2000)
    put(db, "input", "counts", 150, 159, scrolls=3, scroll_ms=1000)
    put(db, "input", "counts", 201, 230, keys=20)
    put(db, "claude", "turn", 10, 100, session="s1", origin="container", repo="r")
    put(db, "claude", "prompt", 230, 230, session="s1", origin="container", repo="r", human=True)


def test_scrolling_belongs_to_the_page_in_front(db):
    desk(db)
    timeline.rebuild(db, [DAY])
    site = rows(db, "SELECT * FROM v_sites")
    assert [(r["host"], r["scrolling_s"], r["keys"]) for r in site] == [("gitlab.com", 3, 0)]
    assert rows(db, "SELECT DISTINCT category FROM segments WHERE host IS NOT NULL") == [{"category": "code review"}]


def test_wait_is_split_at_the_first_look(db):
    desk(db)
    timeline.rebuild(db, [DAY])
    [wait] = rows(db, "SELECT * FROM waits")
    assert (wait["seen"] - wait["since"], wait["answered"] - wait["since"]) == (100 * S, 130 * S)
    assert (wait["elsewhere_ms"], wait["here_ms"], wait["elsewhere_top"]) == (100 * S, 30 * S, "gitlab.com")
    assert wait["origin"] == "container" and wait["tracked"] == 1


def test_presence_goes_quiet_then_away_and_locked_wins(db):
    desk(db, until=2000)
    put(db, "input", "counts", 1990, 1999, keys=1)
    put(db, "input", "counts", 600, 609, clicks=1)
    put(db, "system", "locked", 1000, 1100)
    timeline.rebuild(db, [DAY])
    found = [(s["presence"], (s["start"] - T0) // S) for s in rows(db, "SELECT * FROM segments ORDER BY start")]
    assert [p for p in found if p[1] >= 230] == [
        ("quiet", 230), ("active", 600), ("away", 609), ("locked", 1000), ("away", 1100), ("active", 1990)]


def test_nothing_is_claimed_for_time_not_recorded(db):
    put(db, "claude", "turn", 10, 100, session="s1", origin="host", repo="r")
    put(db, "claude", "prompt", 230, 230, session="s1", human=True)
    timeline.rebuild(db, [DAY])
    assert rows(db, "SELECT * FROM segments") == []
    assert rows(db, "SELECT tracked, seen, away_ms FROM waits") == [{"tracked": 0, "seen": None, "away_ms": None}]


def test_an_agent_that_goes_on_by_itself_did_not_wait(db):
    put(db, "claude", "turn", 10, 100, session="s1", origin="host", repo="r")
    put(db, "claude", "prompt", 120, 120, session="s1", human=False)
    put(db, "claude", "prompt", 230, 230, session="s1", human=True)
    timeline.rebuild(db, [DAY])
    assert rows(db, "SELECT * FROM waits") == []


def test_rebuilding_twice_changes_nothing(db):
    desk(db)
    timeline.rebuild(db, [DAY])
    first = rows(db, "SELECT * FROM segments"), rows(db, "SELECT * FROM waits")
    timeline.rebuild(db, [DAY])
    assert (rows(db, "SELECT * FROM segments"), rows(db, "SELECT * FROM waits")) == first


def test_equal_samples_become_one_interval(db):
    r, key = recorder.Intervals(db), ("window", "focus", "")
    for now, title in ((0, "a"), (1000, "a"), (2000, "b"), (3000, "b")):
        r.update({key}, {key: {"title": title}}, now)
    r.update({key}, {}, 4000)
    assert [(e["start"], e["end"]) for e in rows(db, "SELECT * FROM events")] == [(0, 2000), (2000, 4000)]


def test_input_is_only_counted(db):
    counts = recorder.Input(db)
    for now in (0, 5000, 12_000):
        counts.add("keys", now)
    counts.store()
    assert [json.loads(e["data"]) for e in rows(db, "SELECT * FROM events")] == [
        {"keys": 2, "first_key": 0}, {"keys": 1, "first_key": 12_000}]


def test_wheel_buttons_are_scrolls():
    raw = lambda button: struct.pack("=HII", 2, 123, button) + bytes(12)  # noqa: E731
    assert [x11.button_kind(raw(b)) for b in (1, 3, 4, 5, 9)] == ["clicks", "clicks", "scrolls", "scrolls", "clicks"]


def test_credentials_in_urls_are_blanked():
    pattern = common.config()["redact_params"]
    assert firefox.redact("https://u:p@a.de/x?code=abc&page=2#access_token=t", pattern) == \
        "https://a.de/x?code=REDACTED&page=2#access_token=REDACTED"
    plain = "https://a.de/x?q=a%20b&page=2#L10"
    assert firefox.redact(plain, pattern) == plain


def test_latest_visit_before_the_event_wins():
    h = sqlite3.connect(":memory:")
    h.executescript("CREATE TABLE moz_places(id,url,title); CREATE TABLE moz_historyvisits(place_id,visit_date);")
    now = T0
    h.executemany("INSERT INTO moz_places VALUES(?,?,?)", [(1, "https://a", "t"), (2, "https://b", "t"), (3, "https://c", "t")])
    h.executemany("INSERT INTO moz_historyvisits VALUES(?,?)", [(1, (now - 9000) * 1000), (2, (now - 5000) * 1000), (3, (now + 60_000) * 1000)])
    assert firefox.lookup(h, "t", now) == ("https://b", 2)
    assert firefox.lookup(h, "other", now) == (None, 0)


def test_transcripts_import_once_without_prompt_text(db, tmp_path, monkeypatch):
    folder = tmp_path / "claude/projects/p"
    folder.mkdir(parents=True)
    common_part = {"sessionId": "s1", "timestamp": "2026-12-01T10:00:00.000Z", "gitBranch": "b",
                   "cwd": "/home/x/Desktop/NeoCargo/repo/.claude/worktrees/NCP-1"}
    lines = [
        {**common_part, "type": "user", "uuid": "1", "promptSource": "typed", "origin": {"kind": "human"}, "message": {"content": "secret"}},
        {**common_part, "type": "system", "uuid": "2", "subtype": "turn_duration", "durationMs": 5000},
        {**common_part, "type": "assistant", "uuid": "3", "message": {"content": [{"type": "tool_use", "id": "q", "name": "AskUserQuestion"}]}},
        {**common_part, "type": "user", "uuid": "4", "timestamp": "2026-12-01T10:01:00.000Z", "message": {"content": [{"type": "tool_result", "tool_use_id": "q"}]}},
        {"type": "ai-title", "aiTitle": "T", "sessionId": "s1"}]
    file = folder / "s1.jsonl"
    file.write_text("".join(json.dumps(x) + "\n" for x in lines) + '{"half')
    monkeypatch.setattr(claude_logs, "config", lambda: {"claude_dirs": {"container": str(tmp_path / "claude")}})
    claude_logs.run(db)
    db.execute("DELETE FROM files")
    claude_logs.run(db)
    events = rows(db, "SELECT * FROM events ORDER BY id")
    assert [(e["kind"], e["end"] - e["start"]) for e in events] == [("prompt", 0), ("turn", 5000), ("question", 60_000)]
    assert "secret" not in json.dumps(events)
    assert rows(db, "SELECT origin, title, repo FROM sessions") == [{"origin": "container", "title": "T", "repo": "repo"}]


def test_days_are_derived_again_when_settings_change(db, monkeypatch):
    desk(db)
    assert timeline.stale_days(db) == [DAY]
    timeline.rebuild(db, [DAY])
    assert timeline.stale_days(db) == []
    monkeypatch.setattr(timeline, "version", lambda: 1)
    assert timeline.stale_days(db) == [DAY]


def test_board_shows_the_day(db):
    desk(db)
    timeline.rebuild(db, [DAY])
    found = board.day_board(db, DAY)
    [session] = found["sessions"]
    assert session["turns"] == [[T0 + 10 * S, T0 + 100 * S]]
    assert session["waits"][0][:3] == [T0 + 100 * S, T0 + 230 * S, T0 + 200 * S]
    assert found["waits"]["median_unseen"] == 100 * S and found["from"] == T0 and found["to"] == T0 + 4 * 3_600_000
    assert [f[3] for f in found["focus"]] == ["agents", "code review", "agents"]


def test_a_day_keeps_every_interval_and_only_joins_equal_ones():
    assert board.merge([[0, 100, "a"], [100, 103, "b"], [103, 200, "a"], [200, 300, "a"]]) == [
        [0, 100, "a"], [100, 103, "b"], [103, 300, "a"]]


def test_history_shows_what_took_most_of_each_step():
    short = [[i * 10, i * 10 + 10, "b" if i % 3 else "a"] for i in range(20)]  # b is twice as common
    assert board.sampled(short, 100) == [[0, 200, "b"]]
    assert board.sampled([[0, 20, "a"]], 100) == []


def test_scrolling_is_timed_not_only_counted(db):
    counts = recorder.Input(db)
    for now in (5000, 5250, 5500, 9000):  # three steps in half a second, a pause, one more
        counts.add("scrolls", now)
    counts.store()
    [event] = rows(db, "SELECT data FROM events")
    assert json.loads(event["data"]) == {"scrolls": 4, "scroll_ms": 200 + 500 + 200}


def test_an_older_database_gets_the_new_column(db):
    desk(db)
    timeline.rebuild(db, [DAY])
    db.executescript("DROP TABLE segments; CREATE TABLE segments(start, end, day);")
    again = common.connect()
    assert timeline.stale_days(again) == [DAY]
    timeline.rebuild(again, [DAY])
    assert rows(again, "SELECT sum(scroll_ms) AS ms FROM segments") == [{"ms": 3000}]


def test_a_turn_past_midnight_waits_once_and_is_split(db):
    midnight = 15 * 3600  # seconds after T0, which is 9:00
    put(db, "claude", "turn", midnight - 60, midnight + 40, session="s1", origin="host", repo="r")
    put(db, "claude", "prompt", midnight + 100, midnight + 100, session="s1", origin="host", repo="r", human=True)
    days = [DAY, "2026-12-02"]
    timeline.rebuild(db, days)
    assert [w["day"] for w in rows(db, "SELECT day FROM waits")] == ["2026-12-02"]
    assert [board.day_board(db, d)["agents"] for d in days] == [60 * S, 40 * S]


def test_programs_in_herdr_get_their_own_category(db):
    put(db, "system", "running", 0, 400)
    put(db, "window", "focus", 0, 400, app="herdr-app", title="Herdr")
    for i, program in enumerate(("nvim", "herdr:review", "zsh", None)):
        put(db, "herdr", "focus", i * 100, i * 100 + 100, terminal=f"t{i}", program=program)
        put(db, "input", "counts", i * 100, i * 100 + 99, keys=1)
    timeline.rebuild(db, [DAY])
    assert [s["category"] for s in rows(db, "SELECT category FROM segments ORDER BY start")] == [
        "editor", "code review", "terminal", "terminal"]
    assert [p["name"] for p in board.day_board(db, DAY)["places"]] == ["nvim", "review tab", "shell", "terminal"]


def test_herdr_reports_the_program_or_the_mod(tmp_path, monkeypatch):
    docs = tmp_path / "docs.json"
    docs.write_text(json.dumps({"tabs": [{"root": {"children": [{"id": "p2", "content": {"mod": "review"}}]}}]}))
    tabs = [{"id": "a", "name": "1", "terminals": [{"terminal": "t1", "pane": "p1", "status": None, "app": None}]},
            {"id": "b", "name": "My branch", "terminals": []}]
    status = {}

    def answer(program, *args):
        if args[0] == "get":
            return {"foreground": {"name": "nvim", "argv": ["nvim", "secret"]}}
        return {"spaces": [{"name": "Dev", "tabs": tabs}]} if args[0] == "ls" else status

    monkeypatch.setattr(sources, "run_json", answer)
    herdr = sources.Herdr(None, docs)
    seen = []
    for tab, pane in (("a", "p1"), ("b", "p2"), ("b", "p3")):
        status.update(tab=tab, focused_pane=pane)
        [focus] = herdr.sample().values()
        seen.append((focus["terminal"], focus["program"]))
        assert "secret" not in json.dumps(focus)
    assert seen == [("t1", "nvim"), (None, "herdr:review"), (None, "herdr:my branch")]

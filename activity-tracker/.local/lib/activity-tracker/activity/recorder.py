"""The background recorder: samples the sources once a second and stores intervals."""
import select
import subprocess
import sys
import time

from .common import PAUSE, connect, dumps, now_ms
from .sources import SOURCES
from .x11 import XServer

FLUSH_MS = 10_000      # how much is lost at most if the machine dies
SUSPEND_MS = 15_000    # a longer pause between two ticks means the machine slept
BUCKET_MS = 10_000     # input is counted per this long, and per focused window
REFRESH_S = 120
SCROLL_PAUSE_MS = 1000  # wheel steps closer than this are one stretch of scrolling
SCROLL_STEP_MS = 200    # what the first step of a stretch counts for


class Intervals:
    """Turns repeated samples into rows: equal data extends the row, other data starts a new one."""

    def __init__(self, db):
        self.db, self.open, self.flushed = db, {}, 0

    def update(self, slots, found, now):
        """`slots`: the open keys this source owns. Those missing from `found` end now."""
        for key in slots - found.keys():
            self.close(key, now)
        for key, data in found.items():
            text = dumps(data)
            if key in self.open and self.open[key][1] == text:
                self.open[key][2] = now
                continue
            self.close(key, now)
            row = self.db.execute("INSERT INTO events(source,kind,start,end,data) VALUES(?,?,?,?,?)",
                                  (key[0], key[1], now, now, text)).lastrowid
            self.open[key] = [row, text, now]

    def close(self, key, now):
        if key in self.open:
            self.db.execute("UPDATE events SET end=? WHERE id=?", (now, self.open.pop(key)[0]))

    def close_all(self, now):
        for key in list(self.open):
            self.close(key, now)

    def flush(self, now):
        if now - self.flushed >= FLUSH_MS:
            self.db.executemany("UPDATE events SET end=? WHERE id=?",
                                [(end, row) for row, _, end in self.open.values()])
            self.flushed = now


class Input:
    """Counts per bucket. A bucket also ends when the focus changes, so each belongs to one place."""

    def __init__(self, db):
        self.db, self.counts, self.start, self.last, self.first_key = db, {}, 0, 0, None
        self.scrolled = 0  # when the last wheel step was

    def add(self, what, now, amount=1):
        if self.counts and now - self.start >= BUCKET_MS:
            self.store()
        if not self.counts:
            self.start = now
        self.counts[what] = self.counts.get(what, 0) + amount
        self.last = now
        if what == "scrolls":
            since = now - self.scrolled
            self.counts["scroll_ms"] = self.counts.get("scroll_ms", 0) + (since if since < SCROLL_PAUSE_MS else SCROLL_STEP_MS)
            self.scrolled = now
        if what == "keys" and self.first_key is None:
            self.first_key = now

    def store(self):
        if self.counts:
            data = dict(self.counts)
            if self.first_key is not None:
                data["first_key"] = self.first_key
            self.db.execute("INSERT INTO events(source,kind,start,end,data) VALUES('input','counts',?,?,?)",
                            (self.start, self.last, dumps(data)))
        self.counts, self.first_key = {}, None


def run():
    db, x = connect(), XServer()
    intervals, counts = Intervals(db), Input(db)
    sources = [[source(x), 0.0, set()] for source in SOURCES]
    last, refreshed, focus, child = now_ms(), 0.0, None, None
    try:
        while True:
            deadline = time.monotonic() + 1
            while (left := deadline - time.monotonic()) > 0:
                if not x.d.pending_events():
                    select.select([x], [], [], left)
                kinds = list(x.presses())
                if not PAUSE.exists():
                    for kind in kinds:
                        counts.add(kind, now_ms())
            now = now_ms()
            if now - last > SUSPEND_MS or now < last or PAUSE.exists():
                counts.store()
                intervals.close_all(last)
                x.moved()
                last = now
                if PAUSE.exists():
                    continue
            last = now
            intervals.update({("system", "running", "")}, {("system", "running", ""): {}}, now)
            if moved := x.moved():
                counts.add("moved_px", now, moved)
            for entry in sources:
                source, due, slots = entry
                if time.monotonic() < due:
                    for key in slots & intervals.open.keys():
                        intervals.open[key][2] = now
                    continue
                entry[1] = time.monotonic() + source.every - 0.5
                found = source.sample()
                intervals.update(slots, found, now)
                entry[2] = set(found)
            place = [intervals.open.get(k, [None])[0] for k in (("window", "focus", ""), ("herdr", "focus", ""))]
            if place != focus:
                counts.store()
                focus = place
            intervals.flush(now)
            if time.monotonic() - refreshed > REFRESH_S and (child is None or child.poll() is not None):
                refreshed = time.monotonic()
                child = subprocess.Popen([sys.executable, sys.argv[0], "refresh"])
    finally:
        counts.store()
        intervals.close_all(last)

// A benchmark of typing in a comment box, run only by a tab opened with props { bench: "typing" }.
// Once the diff is loaded and the tab is shown, it opens a comment box in the middle of the diff
// and types into it, one character per tick, without taking the keyboard. A 1 ms probe timer
// sees how long the main thread is blocked (layout and paint of the window included); the
// numbers go to data/review.log.
import { focused } from "herdr";
import { Chunk, Composer, Thread } from "./parts.js";

const TEXT = "The check below runs for every consignment, so a slow lookup here adds up quickly. Could we cache the zone per postcode, or move this into the matcher's batch step? Also the name reads oddly. ";
const RUNS = 3, CHARS = 80, TICK = 60, IDLE = 30;
const time = () => performance.now();
const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b), at = (q) => s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
  return `median ${at(0.5).toFixed(1)}, p95 ${at(0.95).toFixed(1)}, max ${(s[s.length - 1] ?? 0).toFixed(1)} ms`;
};

// JS render time of the tab and its parts (module-wide: the patched renders stay for later tabs).
let js = { tab: 0, parts: 0, renders: 0 };

export function benchTyping(tab, log, cx) {
  js = { tab: 0, parts: 0, renders: 0 };
  for (const C of [tab.constructor, Chunk, Thread, Composer]) {
    const render = C.prototype.render;
    if (render.benched) continue;
    C.prototype.render = function (...a) {
      const s = time();
      try { return render.apply(this, a); } finally { js[C === tab.constructor ? "tab" : "parts"] += time() - s; js.renders++; }
    };
    C.prototype.render.benched = true;
  }
  const shownAt = focused()?.tab;
  let phase = "load", gaps = [], last = time();
  cx.timer.every(1, () => { const t = time(); gaps.push([last, t]); last = t; });
  // The longest probe gap that overlaps [from, to): how long the thread was blocked then.
  const blocked = (from, to) => gaps.reduce((m, [a, b]) => (b > from && a < to ? Math.max(m, b - a) : m), 0);
  const runs = [];
  let run = null, k = 0, marks = [];
  const timer = cx.timer.every(TICK, (cx) => {
    if (phase === "load") {
      if (tab.loading || !tab.parts.length) return;
      // Waits until the tab is shown: only then does it lay out and paint.
      if (focused()?.tab === shownAt) return;
      const rows = tab.base.map((r, i) => [r, i]).filter(([r]) => r.kind === "+" || r.kind === " ");
      const row = rows[Math.floor(rows.length / 2)][1];
      tab.dragStart(row, false); tab.dragEnd();
      tab.jumpToRow(row, cx);
      log(`bench typing: ${tab.base.length} rows, ${tab.parts.length} parts, ${tab.files.length} files, comment on row ${row}`);
      phase = "settle"; k = 0;
      return;
    }
    if (phase === "settle" && ++k < 20) return;
    if (phase === "settle") { phase = "idle"; k = 0; run = { idle: [], keys: [], js: [] }; marks = []; gaps = []; return; }
    const draft = tab.benchDraft;
    const t = time();
    // Each tick closes the window of the previous one.
    if (marks.length) {
      const [from, before] = marks[marks.length - 1];
      run[phase === "idle" ? "idle" : "keys"].push(blocked(from, t));
      if (phase === "type") run.js.push(js.tab + js.parts - before);
    }
    if (phase === "idle" && ++k > IDLE) { phase = "type"; k = 0; marks = []; }
    if (phase === "type" && k >= CHARS) {
      runs.push(run);
      log(`bench run ${runs.length}: keystroke ${stats(run.keys)}; idle ${stats(run.idle)}; JS render ${stats(run.js)}`);
      draft?.set_value("");
      if (runs.length >= RUNS) {
        timer.cancel();
        const all = (f) => runs.flatMap(f);
        log(`bench all: keystroke ${stats(all((r) => r.keys))}; idle ${stats(all((r) => r.idle))}; JS render ${stats(all((r) => r.js))}, ${js.renders} renders`);
        log("bench done");
        tab.cancel();
        phase = "done";
        return;
      }
      phase = "idle"; k = 0; marks = []; gaps = []; run = { idle: [], keys: [], js: [] };
      return;
    }
    if (phase === "type") { draft?.replace(TEXT[k % TEXT.length]); k++; }
    marks.push([time(), js.tab + js.parts]);
    // Keeps the probe's list short.
    if (gaps.length > 4000) gaps = gaps.filter(([, b]) => b > t - 1000);
  });
}

// One day: the numbers, the timeline (you, your input, every Claude session on one time axis), and
// where the time went. `view` is the Activity view (main.js); `view.board` is `activity board DATE`.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { run } from "herdr";
import { boxes, card, clock, colorOf, faded, legend, painted, span, swatch } from "./kit.js";

const AXIS = 22, RIBBON = 38, INPUT = 34, ROW = 24, GAP = 12;
const MAX_ROWS = 12;
/** Picks what the legend sums up as "other": every category without a color of its own. */
export const REST = "\0rest";
const NARROW = 1000;
const labelWidth = (view) => (view.width < NARROW ? 170 : 280);
const plotWidth = (view) => view.width - 90 - labelWidth(view); // less the page's and the card's padding

// ---- Geometry: computed once per loaded day, and again when a category is picked ----

/** The parts of the timeline as { top, height, items }, and the paths to paint. */
export function layoutDay(view, t) {
  const b = view.board;
  const x = (ms) => Math.max(0, Math.min(1, (ms - b.from) / (b.to - b.from)));
  // The busiest sessions, in the order they started.
  const busiest = new Set([...b.sessions].sort((p, q) => q.agent_ms - p.agent_ms).slice(0, view.allRows ? 99 : MAX_ROWS));
  const rows = b.sessions.filter((s) => busiest.has(s));
  const tops = { ribbon: AXIS, input: AXIS + RIBBON + 6, rows: AXIS + RIBBON + 6 + INPUT + GAP };
  const height = tops.rows + Math.max(1, rows.length) * ROW;
  const wide = (l, r) => [l, Math.max(r, l + 0.0012)]; // a short turn still shows
  // The picked category is a bit wider at least, and painted last, so even seconds of it are found.
  const picked = (a, z, top, h) => { const [l, r, ...y] = box(a, z, top, h); return [l, Math.max(r, l + 0.004), ...y]; };
  const box = (a, z, top, h) => [...wide(x(a), x(z)), top / height, (top + h) / height];
  const layers = [];

  const byFill = new Map();
  for (const f of b.focus) {
    const off = view.greyed(f[3]), color = off ? t.dim : colorOf(t, b.colored, f[3]);
    const quiet = f[2] === "quiet";
    const key = `${color}|${quiet}|${off}`;
    if (!byFill.has(key)) byFill.set(key, { off, fill: faded(color, (quiet ? 0.35 : 1) * (off ? 0.3 : 1)), list: [] });
    const draw = view.picked && !off ? picked : box;
    byFill.get(key).list.push(quiet ? draw(f[0], f[1], tops.ribbon + RIBBON * 0.35, RIBBON * 0.3) : draw(f[0], f[1], tops.ribbon, RIBBON));
  }
  for (const { fill, list } of [...byFill.values()].sort((p, q) => q.off - p.off)) layers.push([boxes(list), fill]);

  const amount = (bin) => bin[1] + bin[2] + bin[3];
  const most = Math.max(1, ...b.input.map(amount));
  const gap = (b.to - b.from) * 0.0006;
  if (b.input.length) {
    layers.push([boxes(b.input.map((bin) => {
      const h = Math.max(1.5, INPUT * Math.sqrt(amount(bin) / most));
      return box(bin[0] + gap, bin[0] + b.bin - gap, tops.input + INPUT - h, h);
    })), faded(t.muted, 0.55)]);
  }

  const worked = [], unseen = [], unanswered = [], here = [];
  rows.forEach((s, i) => {
    const top = tops.rows + i * ROW;
    for (const [a, z] of s.turns) worked.push(box(a, z, top + 5, 11));
    for (const [since, answered, seen] of s.waits) {
      // Untracked waits (no `seen`, or before the recorder ran) are drawn like seen ones: no claim.
      if (seen && seen > since) unseen.push(box(since, seen, top + 9, 3));
      unanswered.push(box(seen ?? since, answered, top + 9, 3));
    }
    for (const [a, z] of s.here) here.push(box(a, z, top + 18, 2));
  });
  if (unanswered.length) layers.push([boxes(unanswered), faded(t.blocked, 0.35)]);
  if (unseen.length) layers.push([boxes(unseen), t.blocked]);
  if (worked.length) layers.push([boxes(worked), colorOf(t, b.colored, "agents")]);
  if (here.length) layers.push([boxes(here), faded(t.foreground, 0.75)]);
  return { layers, rows, tops, height, x, hidden: b.sessions.length - rows.length };
}

// ---- What the pointer is on ----

const within = (list, at, slack) => list.find((i) => i[0] <= at && i[1] > at)
  ?? list.find((i) => i[0] - slack <= at && i[1] + slack > at);

/** { key, at, top, title, lines } for the item under the pointer, or null. */
export function hit(view, fx, fy) {
  const b = view.board, g = view.geo;
  const at = b.from + fx * (b.to - b.from), y = fy * g.height;
  const slack = (b.to - b.from) * 0.0025;
  const range = (i) => `${clock(i[0])} – ${clock(i[1])}  ·  ${span(i[1] - i[0])}`;
  const found = (i, top, title, lines, color) => ({ key: `${top}:${i[0]}`, at: (i[0] + i[1]) / 2, top, title, lines, color });
  if (y >= g.tops.ribbon && y < g.tops.input) {
    const f = within(b.focus, at, slack);
    if (!f) return null;
    return found(f, g.tops.input, f[4] ?? f[3], [range(f), f[2] === "quiet" ? `${f[3]}, no input (maybe reading)` : f[3]], f[3]);
  }
  if (y >= g.tops.input && y < g.tops.rows - GAP / 2) {
    const bin = b.input.find((i) => i[0] <= at && i[0] + b.bin > at);
    if (!bin) return null;
    return found([bin[0], bin[0] + b.bin], g.tops.rows, `${clock(bin[0])} – ${clock(bin[0] + b.bin)}`,
      [`${bin[1]} keys  ·  ${bin[2]} clicks  ·  scrolled ${span(bin[4])}`]);
  }
  const index = Math.floor((y - g.tops.rows) / ROW), s = g.rows[index];
  if (!s || y < g.tops.rows) return null;
  const top = g.tops.rows + (index + 1) * ROW, title = s.title ?? s.repo;
  const turn = within(s.turns, at, slack / 2);
  if (turn) return found(turn, top, title, [range(turn), "Claude worked"], "agents");
  const wait = within(s.waits, at, slack / 2);
  if (!wait) return null;
  const [since, answered, seen, kind, elsewhere] = wait;
  const lines = [range(wait), kind === "blocked" ? "Blocked: needed a permission or an answer" : "Finished, waited for your reply"];
  if (seen) lines.push(`Seen after ${span(seen - since)}, answered ${span(answered - seen)} later`);
  if (seen && elsewhere) lines.push(`You were mostly on ${elsewhere}`);
  return found(wait, top, title, lines, "waiting");
}

// ---- Elements ----

export function dayView(view, t) {
  const b = view.board;
  const narrow = view.width < NARROW;
  const lower = narrow ? v_flex() : h_flex().items_start();
  return v_flex().gap(16)
    .child(numbers(view, t, b))
    .child(timeline(view, t, b))
    .child(lower.gap(16)
      .child(whereTo(view, t, b, narrow))
      .child(waiting(view, t, b, narrow)));
}

function numbers(view, t, b) {
  const w = b.waits;
  const tile = (label, value, note, tip) => v_flex().id(`tile-${label}`).tooltip(tip).flex_1().min_w(118).gap(3)
    .child(div().text_size(12).text_color(t.muted).child(label))
    .child(div().text_size(24).font_semibold().text_color(t.foreground).child(value))
    .child(div().text_size(11.5).text_color(t.dim).truncate().child(note));
  return h_flex().px(4).gap(28).items_end().flex_wrap()
    .child(v_flex().flex_none().w(220).gap(0)
      .child(div().text_size(12).text_color(t.muted).child("Active"))
      .child(div().text_size(50).line_height("56px").font_semibold().text_color(t.foreground).child(b.recorded ? span(b.active) : "–"))
      .child(div().text_size(11.5).text_color(t.dim).child(b.recorded ? `plus ${span(b.quiet)} without input` : "not recorded on this day")))
    .child(tile("Agents waited for you", span(w.median), w.count ? `median of ${w.count}` : "no finished turns",
      "From a finished turn to your next prompt in that session"))
    .child(tile("Until you looked", span(w.median_unseen), w.seen ? `when elsewhere: ${w.unseen} of ${w.seen}` : "not recorded",
      "Median from a finished turn until that session was in front of you, counting only the times it wasn't already"))
    .child(tile("Until you answered", span(w.median_seen), "median, once looked at", "From looking at the session to your next prompt: reading, testing, thinking"))
    .child(tile("Claude worked", span(b.agents), `${b.sessions.length} sessions, ${b.prompts} prompts`, "Turn time of all sessions added up"))
    .child(tile("Switches", b.switches == null ? "–" : `${b.switches}`, "per active hour", "Changes between app, site and Claude session"));
}

function hours(view, b) {
  const total = Math.round((b.to - b.from) / 3_600_000);
  const step = [1, 2, 3, 4, 6].find((n) => (plotWidth(view) / total) * n >= 50) ?? 12;
  return Array.from({ length: Math.floor(total / step) + 1 }, (_, i) => b.from + i * step * 3_600_000);
}

function timeline(view, t, b) {
  const g = view.geo, LABELS = labelWidth(view), narrow = view.width < NARROW;
  const label = (top, h) => h_flex().absolute().top(top).left(0).w(LABELS - 14).h(h).items_center().gap(7);
  const labels = div().relative().flex_none().w(LABELS).h(g.height)
    .child(label(g.tops.ribbon, RIBBON).child(div().text_size(13).font_semibold().child("You")))
    .child(label(g.tops.input, INPUT).child(div().text_size(12).text_color(t.muted).child("Keys, clicks, scrolls")))
    .children(g.rows.map((s, i) => sessionLabel(view, t, s, label(g.tops.rows + i * ROW, ROW), i)));
  const tip = view.hover;
  const plot = div().id("plot").relative().flex_1().min_w(0).h(g.height)
    .on_size_change((size) => { view.plot = size; })
    .on_mouse_move((e, cx) => view.point(e.local_position, cx))
    .on_hover((inside, cx) => { if (!inside) view.point(null, cx); })
    .children(hours(view, b).map((ms) => {
      const left = `${(g.x(ms) * 100).toFixed(3)}%`;
      return div().absolute().left(left).top(0).h(g.height)
        .child(div().absolute().top(AXIS - 4).left(0).w(1).h(g.height - AXIS + 4).bg(t.border))
        .when(ms < b.to, (el) => el.child(div().absolute().top(0).left(0).w(44).text_size(11).text_color(t.dim).child(clock(ms))));
    }))
    .children(painted(g.layers))
    .when(!b.focus.length, (el) => el.child(h_flex().absolute().left(0).top(g.tops.ribbon).h(RIBBON).w_full().px(12).items_center()
      .rounded(6).bg(t.raised).text_size(12).text_color(t.muted)
      .child(div().flex_1().min_w(0).truncate().child(b.recorded ? "Nothing yet" : narrow ? "Not recorded" : "The recorder wasn't running. Claude's sessions come from its own logs."))))
    .when(b.now > b.from && b.now < b.to, (el) => el.child(div().absolute().left(`${g.x(b.now) * 100}%`).top(AXIS - 4).w(2).h(g.height - AXIS + 4).rounded(1).bg(t.accent)))
    .when(Boolean(tip), (el) => el.child(tooltip(t, b, g, tip)));
  const shown = b.colored.filter((c) => b.categories.some(([name]) => name === c));
  const others = b.categories.some(([name]) => !b.colored.includes(name));
  return card(t, "Timeline", b.focus.length ? "low bars: in front of you, but no input for 2 minutes" : "")
    .child(h_flex().items_start().child(labels).child(plot))
    .when(g.hidden > 0 || view.allRows, (el) => el.child(div().id("more").cursor_pointer().text_size(12).text_color(t.muted)
      .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => view.toggleRows(cx))
      .child(view.allRows ? "Show the busiest sessions only" : `Show ${g.hidden} more sessions`)))
    .child(h_flex().flex_wrap().gap(16).pt(2).text_size(11.5)
      .children(shown.map((c) => pickable(view, t, c, legend(t, view.greyed(c) ? faded(t.dim, 0.3) : colorOf(t, b.colored, c), c))))
      .when(others, (el) => el.child(pickable(view, t, REST, legend(t, b.colored.includes(view.picked) ? faded(t.dim, 0.3) : t.dim, "other"))))
      .when(b.sessions.length > 0, (el) => el
        .when(b.focus.length > 0, (l) => l.child(div().w(1).h(14).bg(t.border)))
        .child(legend(t, colorOf(t, b.colored, "agents"), "Claude works"))
        .when(b.recorded, (l) => l.child(legend(t, t.blocked, "waits, you haven't looked", 3)))
        .child(legend(t, faded(t.blocked, 0.35), "waits for your reply", 3))
        .when(b.recorded, (l) => l.child(legend(t, faded(t.foreground, 0.75), "in front of you", 2)))));
}

/** A legend entry that does the same as the category's row in "Where your time went". */
function pickable(view, t, name, entry) {
  return div().id(`legend-${name === REST ? "rest" : name}`).px(6).py(3).mx(-6).my(-3).rounded(6).cursor_pointer()
    .bg(view.picked === name ? t.selected : t.surface).hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => view.pick(name, cx)).child(entry);
}

/** A running session is a link to its terminal. */
function sessionLabel(view, t, s, el, i) {
  const live = Boolean(s.terminal);
  return el.id(`session-${i}`)
    .tooltip(`${s.title ?? "Untitled session"}\n${s.repo} · ${s.origin}\n${s.prompts} prompts, Claude worked ${span(s.agent_ms)}${live ? "\nClick to go there" : ""}`)
    .when(live, (row) => row.cursor_pointer().on_click(() => run("agent.focus", { terminal: s.terminal })))
    .child(div().flex_none().size(6).rounded(3).bg(live ? t.done : t.border))
    .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(live ? t.foreground : t.muted).child(s.title ?? s.repo ?? "session"))
    .when(view.width >= NARROW, (row) => row.child(div().flex_none().max_w(110).truncate().text_size(11).text_color(t.dim).child(s.repo ?? "")));
}

function tooltip(t, b, g, tip) {
  const at = g.x(tip.at);
  const color = tip.color === "waiting" ? t.blocked : tip.color ? colorOf(t, b.colored, tip.color) : t.muted;
  // In the lower half it opens upwards: whatever comes after the plot is painted over it.
  const up = tip.top > g.height / 2;
  const el = v_flex().absolute().w(290).px(12).py(9).gap(3).rounded(8)
    .bg(t.popover).border_1().border_color(t.input).shadow_lg()
    .child(h_flex().gap(7).items_center().child(swatch(color))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(tip.title)))
    .children(tip.lines.map((l) => div().text_size(11.5).text_color(t.muted).child(l)));
  up ? el.bottom(g.height - tip.top + ROW + 3) : el.top(tip.top + 5);
  return at < 0.5 ? el.left(`${at * 100}%`) : el.right(`${(1 - at) * 100}%`);
}

/** A row of a bar list: name, bar, value. */
function barRow(t, name, share, color, value, ink) {
  return h_flex().h(26).gap(10).items_center()
    .child(div().flex_none().w(130).truncate().text_size(12.5).text_color(ink).child(name))
    .child(div().flex_1().min_w(0).h(10).child(div().h_full().min_w(2).w(`${(share * 100).toFixed(2)}%`).rounded_r(4).bg(color)))
    .child(div().flex_none().w(62).text_right().text_size(12.5).text_color(t.muted).child(value));
}

function whereTo(view, t, b, narrow) {
  const most = Math.max(1, ...b.categories.map((c) => c[1]));
  const el = card(t, "Where your time went", b.categories.length ? "active time; click a row to see only that one, here and in the timeline" : "");
  if (!b.categories.length) return width(el, narrow).child(empty(t, b.recorded ? "Nothing yet." : "Not recorded on this day."));
  return width(el, narrow)
    .child(v_flex().children(b.categories.map(([name, ms]) => div().id(`cat-${name}`).px(6).mx(-6).rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => view.pick(name, cx))
      .child(barRow(t, name, ms / most, view.greyed(name) ? faded(t.dim, 0.3) : colorOf(t, b.colored, name), span(ms), view.greyed(name) ? t.dim : t.foreground)))))
    .when(b.places.length > 0, (c) => c
      .child(div().h(1).bg(t.border))
      .child(siteRow(t, "Site or program", ["active", "no input", "scrolling", "keys"], t.dim))
      .child(v_flex().children(b.places.map((s) => siteRow(t, s.name, [span(s.active), span(s.quiet), span(s.scroll_ms), `${s.keys}`], t.foreground, colorOf(t, b.colored, s.category))))));
}

function siteRow(t, name, values, ink, color) {
  return h_flex().h(23).gap(8).items_center().text_size(12)
    .child(color ? swatch(color, 7, 7) : div().w(7))
    .child(div().flex_1().min_w(0).truncate().text_color(ink).child(name))
    .children(values.map((v) => div().flex_none().w(64).text_right().text_color(color ? t.muted : t.dim).child(v)));
}

function waiting(view, t, b, narrow) {
  const all = b.sessions.flatMap((s) => s.waits.map((w) => ({ s, since: w[0], answered: w[1], seen: w[2], elsewhere: w[4] })));
  // Over an hour is a session put aside, not one kept waiting.
  const top = all.filter((w) => w.answered - w.since < 3_600_000).sort((p, q) => (q.answered - q.since) - (p.answered - p.since)).slice(0, 9);
  const el = width(card(t, "Longest waits", top.length ? "up to an hour; longer ones count as put aside" : ""), narrow);
  if (!top.length) return el.child(empty(t, "No agent waited for you."));
  const most = top[0].answered - top[0].since;
  const pc = (ms) => `${((ms / most) * 100).toFixed(2)}%`;
  return el
    .child(v_flex().children(top.map((w, i) => h_flex().id(`wait-${i}`).h(38).gap(12).items_center()
      .child(div().flex_none().w(40).text_size(12).text_color(t.dim).child(clock(w.since)))
      .child(v_flex().flex_1().min_w(0).gap(5)
        .child(h_flex().gap(8)
          .child(div().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(w.s.title ?? w.s.repo))
          .child(div().flex_none().text_size(11.5).text_color(t.dim).child(w.seen && w.elsewhere ? `you: ${w.elsewhere}` : "")))
        .child(h_flex().h(6).gap(2)
          .when(Boolean(w.seen) && w.seen > w.since, (r) => r.child(div().h_full().w(pc(w.seen - w.since)).bg(t.blocked)))
          .child(div().h_full().w(pc(w.answered - (w.seen ?? w.since))).rounded_r(3).bg(faded(t.blocked, 0.35)))))
      .child(div().flex_none().w(62).text_right().text_size(12.5).text_color(t.muted).child(span(w.answered - w.since))))))
    .child(h_flex().gap(16).text_size(11.5)
      .child(legend(t, t.blocked, "until you looked", 6))
      .child(legend(t, faded(t.blocked, 0.35), b.recorded ? "until you answered" : "until you answered (looking wasn't recorded)", 6)));
}

const width = (el, narrow) => (narrow ? el.w_full() : el.flex_1());
const empty = (t, text) => div().py(8).text_size(12.5).text_color(t.dim).child(text);

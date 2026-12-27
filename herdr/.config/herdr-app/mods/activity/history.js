// The last four weeks, a row per day: your focus above, Claude's turns below, on a 24 hour axis.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { boxes, card, colorOf, dateOf, faded, legend, monthDay, painted, span, weekday } from "./kit.js";

const LABEL = 128, ROW = 34, COLUMNS = [["Active", 74], ["Claude", 74], ["Prompts", 62], ["Waited", 74]];

export function layoutHistory(view, t) {
  const h = view.history;
  return h.days.map((d) => {
    const x = (ms) => Math.max(0, Math.min(1, (ms - d.start) / (d.end - d.start)));
    const box = (i, top, bottom) => [x(i[0]), Math.max(x(i[1]), x(i[0]) + 0.001), top, bottom];
    const fills = new Map();
    for (const f of d.focus) {
      const quiet = f[2] === "quiet", color = colorOf(t, h.colored, f[3]), key = `${color}|${quiet}`;
      if (!fills.has(key)) fills.set(key, { fill: faded(color, quiet ? 0.35 : 1), list: [] });
      fills.get(key).list.push(quiet ? box(f, 0.26, 0.42) : box(f, 0.12, 0.56));
    }
    const layers = [...fills.values()].map(({ fill, list }) => [boxes(list), fill]);
    if (d.turns.length) layers.push([boxes(d.turns.map((i) => box(i, 0.68, 0.84))), faded(colorOf(t, h.colored, "agents"), 0.75)]);
    return layers;
  });
}

export function historyView(view, t) {
  const h = view.history;
  const cell = (text, w, ink) => div().flex_none().w(w).text_right().text_size(12).text_color(ink).child(text);
  const head = h_flex().h(20).items_center()
    .child(div().flex_none().w(LABEL))
    .child(div().relative().flex_1().min_w(0).h(16).children([0, 4, 8, 12, 16, 20].map((hour) =>
      div().absolute().left(`${(hour / 24) * 100}%`).text_size(11).text_color(t.dim).child(`${String(hour).padStart(2, "0")}:00`))))
    .children(COLUMNS.map(([name, w]) => cell(name, w, t.dim)));
  const rows = h.days.map((d, i) => {
    const weekend = [0, 6].includes(dateOf(d.day).getDay());
    const any = d.recorded || d.turns.length;
    return h_flex().id(`day-${d.day}`).h(ROW).items_center().rounded(6).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => view.go(d.day, cx))
      .child(h_flex().flex_none().w(LABEL).pl(8).gap(8)
        .child(div().w(30).text_size(12).text_color(weekend ? t.dim : t.muted).child(weekday(d.day).slice(0, 3)))
        .child(div().text_size(12).text_color(any ? t.foreground : t.dim).child(monthDay(d.day).replace(/([A-Z][a-z]{2})[a-z]+/, "$1"))))
      .child(div().relative().flex_1().min_w(0).h_full()
        .children([0, 4, 8, 12, 16, 20, 24].map((hour) => div().absolute().top(0).left(`${(hour / 24) * 100}%`).w(1).h_full().bg(t.border)))
        .children(painted(view.historyLayers[i])))
      .child(cell(d.recorded ? span(d.active) : "–", COLUMNS[0][1], d.recorded ? t.foreground : t.dim))
      .child(cell(d.agents ? span(d.agents) : "–", COLUMNS[1][1], d.agents ? t.foreground : t.dim))
      .child(cell(d.prompts ? `${d.prompts}` : "–", COLUMNS[2][1], d.prompts ? t.foreground : t.dim))
      .child(cell(span(d.wait), COLUMNS[3][1], d.wait ? t.foreground : t.dim));
  });
  const used = h.colored.filter((c) => h.days.some((d) => d.focus.some((f) => f[3] === c)));
  return card(t, "Last four weeks", "click a day to open it; “Waited” is the median from a finished turn to your reply")
    .child(v_flex().child(head).children(rows))
    .child(h_flex().flex_wrap().gap(16).text_size(11.5)
      .children(used.map((c) => legend(t, colorOf(t, h.colored, c), c)))
      .child(legend(t, faded(colorOf(t, h.colored, "agents"), 0.75), "Claude works (lower line)", 4)));
}

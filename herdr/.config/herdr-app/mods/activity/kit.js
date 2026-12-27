// Colors, formats and small elements shared by the two views. `t` is herdr's theme().
import { div, PathBuilder } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { settings } from "herdr";

// Fill colors, in the order of "colored" in activity's config.json. The theme's own ANSI colors are
// too light and too close to each other for this. Checked for color blindness and contrast on
// tokyonight-moon (dark) and on white (light); keep the order when changing one.
const DARK = ["#5b8def", "#e0793f", "#22a699", "#c29026", "#d9639b", "#5fa84a", "#9d86ee"];
const LIGHT = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2"];

/** The fill of a category. One that isn't in `colored` is gray, like "other". */
export function colorOf(t, colored, category) {
  const at = colored.indexOf(category);
  const palette = settings().dark === false ? LIGHT : DARK;
  return at >= 0 && at < palette.length ? palette[at] : t.dim;
}

/** `color` (#rrggbb) with an opacity. */
export const faded = (color, opacity) => color.slice(0, 7) + Math.round(opacity * 255).toString(16).padStart(2, "0");

/** One shape from many boxes, each [left, right, top, bottom] as fractions of the element. */
export function boxes(list) {
  const p = PathBuilder.fill();
  const pc = (f) => `${(f * 100).toFixed(4)}%`;
  for (const [l, r, a, b] of list) {
    p.move_to(pc(l), pc(a)).line_to(pc(r), pc(a)).line_to(pc(r), pc(b)).line_to(pc(l), pc(b)).close();
  }
  return p.build();
}

/** Draws [path, fill] pairs over the whole parent. */
export const painted = (layers) => layers.map(([path, fill]) =>
  globalThis.window.paint_path(path, fill).absolute().top(0).left(0).size_full());

const pad = (n) => String(n).padStart(2, "0");

export function clock(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "48s", "12m", "3h 05m"; seconds are kept up to ten minutes. */
export function span(ms) {
  if (ms == null) return "–";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 600) return `${Math.floor(s / 60)}m ${pad(s % 60)}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${pad(m % 60)}m`;
}

export const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// Noon, so adding days never lands on the wrong date when the clocks change.
export const dateOf = (key) => new Date(`${key}T12:00:00`);
export function shift(key, days) {
  const d = dateOf(key);
  d.setDate(d.getDate() + days);
  return dayKey(d);
}
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const weekday = (key) => WEEKDAYS[dateOf(key).getDay()];
export const monthDay = (key) => `${dateOf(key).getDate()} ${MONTHS[dateOf(key).getMonth()]}`;

export function swatch(color, w = 9, h = 9) {
  return div().flex_none().w(w).h(h).rounded(Math.min(3, h / 2)).bg(color);
}

/** One entry of a legend. */
export function legend(t, color, text, h = 9) {
  return h_flex().gap(6).items_center().child(swatch(color, 12, h)).child(div().text_color(t.muted).child(text));
}

export function card(t, title, note) {
  return v_flex().min_w(0).p(18).gap(12).rounded(12).bg(t.surface).border_1().border_color(t.border)
    .child(h_flex().items_center().gap(10)
      .child(div().flex_none().text_size(14).font_semibold().text_color(t.foreground).child(title))
      .child(div().flex_1().min_w(0).truncate().pt(2).text_size(11.5).text_color(t.dim).child(note ?? "")));
}

export function button(t, id, label, tip, on, onClick) {
  return div().id(id).flex_none().h(28).px(11).flex().items_center().rounded(7).cursor_pointer().text_size(12.5)
    .bg(on ? t.selected : t.surface).text_color(on ? t.foreground : t.muted)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .tooltip(tip).on_click((_e, cx) => onClick(cx)).child(label);
}

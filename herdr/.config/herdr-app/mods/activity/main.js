// What I did all day: draws what the activity tracker (~/dotfiles/activity-tracker) recorded.
// Opened as a dialog (ctrl-shift-a, the palette) it only opens or goes to its tab.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, exec, focused, home, panes, props, run, settings, spaces, theme, window } from "herdr";
import { REST, dayView, hit, layoutDay } from "./day.js";
import { historyView, layoutHistory } from "./history.js";
import { button, dayKey, monthDay, shift, weekday } from "./kit.js";

const REFRESH_MS = 30_000;
const DAYS = 28;

/** The `command` prop is for tests: the same program with made-up data. */
const command = () => props()?.command ?? `${home()}/.local/bin/activity`;

export default class Activity extends View {
  init(p, cx) {
    this.mode = "day"; this.day = props()?.day ?? p?.day ?? dayKey(new Date()); this.width = 1400;
    this.board = this.history = this.error = this.hover = null;
    this.picked = null; // the one category in color, REST for all without a color of their own, or null
    this.handle = cx.focus_handle();
    if (props()?.overlay) return checking() ? undefined : this.openTab();
    this.load(cx);
    cx.timer.every(300, () => this.takeKeys());
    cx.timer.every(REFRESH_MS, (cx) => {
      if (window()?.visible && this.onScreen() && (this.mode === "history" || this.day === dayKey(new Date()))) this.load(cx);
    });
  }

  /**
   * Makes the keys work without a click first, when this becomes the focused pane: opened or come
   * back to. Never otherwise, that would take the keyboard from a terminal or a dialog. A timer
   * looks, because a tab isn't rendered while it's hidden.
   */
  takeKeys() {
    const pane = focused()?.pane;
    const mine = Boolean(pane) && panes().some((p) => p.mod === "activity" && p.pane === pane);
    if (mine && !this.mine) this.handle.focus();
    this.mine = mine;
  }

  openTab() {
    const open = panes().find((pane) => pane.mod === "activity");
    const space = open && spaces().find((s) => s.tabs.some((tab) => tab.id === open.tab));
    closeOverlay(props().overlay);
    if (space) { run("space.select", { id: space.id }); run("tab.select", { id: open.tab }); }
    else run("tab.new", { name: "Activity", mod: "activity", ...(focused()?.space ? { space: focused().space } : {}) });
  }

  onScreen() {
    const tab = focused()?.tab;
    return !tab || panes().some((pane) => pane.mod === "activity" && pane.tab === tab);
  }

  load(cx) {
    const { mode, day } = this;
    cx.spawn(async (cx) => {
      let data = null, error = null;
      try {
        const r = await exec(command(), ["board", mode === "day" ? day : String(DAYS)]);
        if (r.code) throw new Error(r.stderr.trim().split("\n").pop() || `activity ended with ${r.code}`);
        data = JSON.parse(r.stdout);
      } catch (e) { error = String(e?.message ?? e); }
      if (mode !== this.mode || day !== this.day) return; // moved on meanwhile
      this.error = error;
      if (data) { this[mode === "day" ? "board" : "history"] = data; this.arrange(); }
      cx.notify();
    });
  }

  /** Reads the newest events in first; the recorder itself does that only every two minutes. */
  refresh(cx) {
    if (this.refreshing) return;
    this.refreshing = true; cx.notify();
    cx.spawn(async (cx) => {
      let failed = null;
      try {
        const r = await exec(command(), ["refresh"]);
        if (r.code) failed = r.stderr.trim().split("\n").pop() || `activity ended with ${r.code}`;
      } catch (e) { failed = String(e?.message ?? e); }
      this.refreshing = false;
      if (failed) this.error = failed;
      else this.load(cx);
      cx.notify();
    });
  }

  arrange() {
    const t = theme();
    this.colors = JSON.stringify(t);
    if (this.board) this.geo = layoutDay(this, t);
    if (this.history) this.historyLayers = layoutHistory(this, t);
  }

  go(day, cx) {
    if (day > dayKey(new Date())) return;
    Object.assign(this, { mode: "day", day, board: null, hover: null, picked: null, allRows: false });
    this.load(cx); cx.notify();
  }

  show(mode, cx) {
    if (mode === "day") return this.go(this.day, cx);
    this.mode = mode; this.hover = null;
    this.load(cx); cx.notify();
  }

  pick(name, cx) { this.picked = this.picked === name ? null : name; this.arrange(); cx.notify(); }
  greyed(category) {
    if (this.picked === REST) return this.board.colored.includes(category);
    return this.picked !== null && this.picked !== category;
  }
  toggleRows(cx) { this.allRows = !this.allRows; this.hover = null; this.arrange(); cx.notify(); }

  /** Redraws only when the pointer reaches another item: a redraw covers the whole window. */
  point(at, cx) {
    const next = at && this.plot && this.board ? hit(this, at.x / this.plot.width, at.y / this.plot.height) : null;
    if (next?.key === this.hover?.key) return;
    this.hover = next; cx.notify();
  }

  key(e, cx) {
    if (e.modifiers?.control || e.modifiers?.alt || e.modifiers?.platform) return;
    if (e.key === "left") this.go(shift(this.day, -1), cx);
    else if (e.key === "right") this.go(shift(this.day, 1), cx);
    else if (e.key === "t") this.go(dayKey(new Date()), cx);
    else if (e.key === "r" || e.key === "f5") this.refresh(cx);
    else if (e.key === "h") this.show(this.mode === "day" ? "history" : "day", cx);
    else return;
    cx.stop_propagation();
  }

  header(t) {
    const today = dayKey(new Date()), history = this.mode === "history";
    const name = this.day === today ? "Today" : this.day === shift(today, -1) ? "Yesterday" : weekday(this.day);
    return h_flex().gap(6).items_center()
      .child(h_flex().flex_1().min_w(0).gap(10).items_center()
        .child(div().text_size(22).font_semibold().text_color(t.foreground).child(history ? "History" : name))
        .child(div().pt(5).text_size(14).text_color(t.muted).child(history ? "" : monthDay(this.day))))
      .when(!history, (el) => el
        .child(button(t, "prev", "‹", "Day before (←)", false, (cx) => this.go(shift(this.day, -1), cx)))
        .child(button(t, "next", "›", "Day after (→)", false, (cx) => this.go(shift(this.day, 1), cx)))
        .child(button(t, "today", "Today", "Today (t)", false, (cx) => this.go(today, cx))))
      .child(button(t, "refresh", this.refreshing ? "Refreshing…" : "↻ Refresh", "Read in the newest activity (r or F5)", false, (cx) => this.refresh(cx)))
      .child(div().w(8))
      .child(button(t, "day", "Day", "One day (h switches)", !history, (cx) => this.show("day", cx)))
      .child(button(t, "history", "History", "Last four weeks (h switches)", history, (cx) => this.show("history", cx)));
  }

  render() {
    const t = theme();
    if (props()?.overlay) return div().size_full().bg(t.popover);
    if (this.colors && this.colors !== JSON.stringify(t)) this.arrange();
    const ready = this.mode === "day" ? this.board : this.history;
    const body = this.error ? div().text_size(13).text_color(t.blocked).child(`Couldn't read the activity data: ${this.error}`)
      : !ready ? div().text_size(13).text_color(t.dim).child("Loading…")
        : this.mode === "day" ? dayView(this, t) : historyView(this, t);
    return v_flex().id("activity").track_focus(this.handle).size_full().bg(t.background).text_color(t.foreground)
      .on_key_down((e, cx) => this.key(e, cx))
      .on_mouse_down("left", () => this.handle.focus())
      .on_size_change((size, cx) => { 
        const width = size.width / (settings().zoom || 1); // the event reports window pixels
        if (Math.abs(width - this.width) > 8) { this.width = width; cx.notify(); }
       })
      .child(v_flex().id("activity-scroll").flex_1().min_h(0).overflow_y_scrollbar().px(26).py(20).gap(18)
        .child(this.header(t)).child(body));
  }
}

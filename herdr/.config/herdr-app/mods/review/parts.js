// The pieces of the diff, each a nested view that redraws on its own: a chunk of diff lines, a
// comment thread, and the box to write a new comment. Typing in a box then redraws that box only,
// not the whole diff. They draw from their review tab's data (OWNERS) and call its methods; the
// tab tells a piece to redraw by giving it new props (a higher `v`).
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Textarea, TextareaState, TextView } from "gpui-base";
import { settings, theme } from "herdr";
import { colorLayers, syntaxColors } from "./highlight.js";

/** Each open review tab by its key. */
export const OWNERS = new Map();
/** The text boxes that have the keyboard now: while one has it, letters are typed, not shortcuts. */
export const TYPING = new Set();
export function trackTyping(state) {
  state.on("focus", () => TYPING.add(state));
  state.on("blur", () => TYPING.delete(state));
}

export const plural = (n, word, many = word + "s") => `${n} ${n === 1 ? word : many}`;
export const fileColor = (t, status) => (status === "A" ? t.ansi2 : status === "D" ? t.ansi1 : t.ansi3);
export const commentColor = (t, status) => (status === "resolved" ? t.ansi2 : status === "answered" ? t.ansi4 : t.ansi3);

export function badge(text, color) {
  return div().px(6).rounded(4).flex_none().bg(color + "33").text_color(color).text_size(11).font_semibold().child(text);
}

export function button(id, label, t, on_click, { solid = false, color = null, tip = null, disabled = false } = {}) {
  return div().id(id).h(26).px(10).flex().items_center().flex_none().rounded(6).text_size(12)
    .when(disabled, (e) => e.bg(t.hover).text_color(t.dim))
    .when(!disabled && solid, (e) => e.cursor_pointer().bg(t.solid).text_color(t.solid_foreground))
    .when(!disabled && !solid, (e) => e.cursor_pointer().border_1().border_color(t.border).text_color(color ?? t.foreground).hover((s) => s.bg(t.hover)))
    .when(Boolean(tip), (e) => e.tooltip(tip))
    .when(!disabled, (e) => e.on_click(on_click)).child(label);
}

/** A small icon button, as on a GitLab comment: pencil, trash. */
function iconButton(id, name, t, tip, on_click, disabled = false) {
  return div().id(id).w(24).h(24).flex().flex_none().items_center().justify_center().rounded(6).tooltip(tip)
    .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(on_click))
    .child(svg(`mods/review/${name}.svg`).size(14).text_color(disabled ? t.dim : t.muted));
}

/** A text box's state that redraws its view when it turns empty or not (for the Save button),
 *  and saves on Ctrl+Enter: the textarea takes Enter itself, so a key handler around it never
 *  sees it; it reports Ctrl/Cmd+Enter as "submit". */
function draftState(view, placeholder, rows, submit) {
  const state = TextareaState.new({ placeholder, rows });
  view.empty = true;
  state.on("change", (_e, cx) => {
    const empty = !state.value().trim();
    if (empty !== view.empty) { view.empty = empty; cx.notify(); }
  });
  state.on("submit", (_e, cx) => submit(cx));
  trackTyping(state);
  return state;
}

const zoom = () => settings().zoom ?? 1;
export const mono = () => settings().font_family ?? "JetBrains Mono";

// Plain text as Markdown that shows it as it is: punctuation escaped, spaces kept (no-break).
const PUNCT = /[!-\/:-@\[-`{-~]/;
/** One line as Markdown, and where each of its characters starts in it (for highlights). */
export function mdLine(text) {
  // A zero-width space first: Markdown drops spaces (even no-break ones) at a line's start.
  let md = "\u200b";
  const at = new Array(text.length + 1);
  for (let i = 0; i < text.length; i++) {
    at[i] = md.length;
    const ch = text[i];
    md += ch === " " ? "\u00a0" : PUNCT.test(ch) ? "\\" + ch : ch;
  }
  at[text.length] = md.length;
  return { md, at };
}
/** Lines of plain text as Markdown, one hard break between lines. */
export const plainMd = (text) => text.split("\n").map((l) => mdLine(l).md).join("  \n");
// Comments are Markdown as written; a single newline still breaks the line, as typed.
const commentMd = (text) => (text || " ").replace(/\n/g, "  \n");
// A text field keeps its clicks: the tab focuses itself on a press for Ctrl+F otherwise.
const field = (el) => div().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(el);


class Part extends View {
  init(p) { this.p = p; }
  update(p) { this.p = p; }
  get owner() { return OWNERS.get(this.p?.owner); }
}

/** Diff lines [start, end) of one file; a press on a line's numbers comments on it. */
export class Chunk extends Part {
  render() {
    const o = this.owner, part = o?.partByKey.get(this.p.key);
    if (!part) return div();
    // Far from the view: only its height (the tab's cull).
    if (!o.near.has(part.key)) return div().w_full().min_w(o.width).flex_none().h((part.end - part.start + (part.folded ? 2 : 0)) * (o.m?.row ?? 0));
    const t = theme(), m = o.m, lines = [], marks = [], code = [], s = o.search;
    // The file name row has its own text; the code starts under it.
    const from = o.base[part.start]?.kind === "file" ? part.start + 1 : part.start;
    let offset = 0;
    for (let k = part.start; k < part.end; k++) {
      const r = o.base[k];
      if (k < from) continue;
      const text = r.kind === "@" || r.kind === "file" || r.kind === "more" ? "" : (r.text ?? "").slice(0, 400);
      const { md, at } = mdLine(text);
      code.push({ text, hl: r.hl, start: offset, at });
      for (const i of s.byRow?.get(k) ?? []) {
        const x = s.matches[i].at, end = Math.min(x + s.length, at.length - 1);
        if (x < at.length - 1) marks.push([offset + at[x], offset + at[end], i === s.at]);
      }
      lines.push(md); offset += md.length + 3;
    }
    // All code of the chunk as one selectable text over the rows; every match marked, the current one stronger.
    let text = TextView.markdown("code", lines.join("  \n")).selectable(true)
      .on_selection_change((sel, cx) => { o.copied = sel?.text ?? null; this.picked = sel?.range ?? null; cx.notify(); });
    for (const [a, b, current] of marks) text = text.highlight_range(a, b, current ? t.ansi3 + "cc" : t.ansi3 + "55");
    // Syntax colors: one text per color over the selectable text, which then draws none of its own.
    // The theme's selection color is too close to some of them: a settled selection shows inverted.
    const colors = [...syntaxColors(t), t.background], layers = code.some((l) => l.hl) ? colorLayers(code, this.picked) : null;
    if (layers && this.picked) text = text.highlight_range(this.picked.start, this.picked.end, t.foreground);
    const codeBox = () => div().absolute().top((from - part.start) * m.row).left(m.gutters + 18)
      .w(Math.max(200, o.width - m.gutters - 18)).line_height(`${m.row}px`);
    return v_flex().id("chunk").relative().w_full().min_w(o.width).font_family(mono())
      // Press on line numbers and drag over more, as in GitLab; the box opens on release (the tab's
      // window-wide mouse-up). Shift extends the open selection. The tab's timer redraws.
      .on_mouse_down("left", (e, cx) => {
        const x = (e.local_position?.x ?? Infinity) / zoom(), y = (e.local_position?.y ?? -1) / zoom();
        if (x > m.gutters || y < 0) return;
        const k = part.start + Math.floor(y / m.row), kind = o.base[k]?.kind;
        if (kind === "@" || kind === "more") return o.expand(k);
        // The open box's own lines: the tab must not take the keyboard from the box.
        if (k < part.end && o.dragStart(k, e.modifiers.shift) === true) cx.stop_propagation();
      })
      .on_mouse_move((e) => {
        // The line under the pointer, for the o key.
        const at = part.start + Math.floor((e.local_position?.y ?? -1) / zoom() / m.row);
        o.hover = at >= part.start && at < part.end ? at : null;
        if (!o.drag) return;
        if (e.pressed_button !== "left") return o.dragEnd();
        const k = part.start + Math.floor((e.local_position?.y ?? -1) / zoom() / m.row);
        if (k >= part.start && k < part.end) o.dragMove(k);
      })
      .child(o.lineRows(part.start, part.end, t, m))
      // A TextView takes only its own text color, not its parent's.
      .when(lines.length > 0, (e) => e.child(codeBox().child(text.text_color(layers ? "#00000000" : t.foreground))))
      .when(Boolean(layers), (e) => e.children(layers.flatMap((l, g) => (l ? [codeBox().whitespace_nowrap().text_color(colors[g]).child(l)] : []))))
      .when(Boolean(part.folded), (e) => e.child(h_flex().h(m.row * 2).px(14).gap(10).items_center().text_color(t.muted)
        .child(`${part.folded} diff lines, folded to keep the review quick.`)
        .child(button("unfold", "Show them", t, () => o.unfold(part.file.path)))));
  }
}

/** One comment with its replies, Reply, Resolve or Reopen; Edit (while open) and Delete at its top right. */
export class Thread extends Part {
  init(p) {
    super.init(p);
    this.draft = draftState(this, "Your reply", 3, (cx) => this.send(cx));
    this.replying = false;
    // Editing the comment: its own box, holding the comment as written.
    this.editor = { empty: false };
    this.editDraft = draftState(this.editor, "Your comment", 4, (cx) => this.saveEdit(cx));
    this.editing = false;
  }

  startEdit(c, cx) {
    const o = this.owner;
    if (o.blocked()) return o.say(o.blocked());
    this.editing = true; this.replying = false;
    this.editDraft.set_value(c.comment); this.editor.empty = !c.comment.trim(); this.unfolded = true;
    cx.notify();
    cx.timer.after(60, () => this.editDraft.focus());
  }

  stopEdit(cx) { this.editing = false; this.editDraft.blur(); cx.notify(); }

  saveEdit(cx) {
    const text = this.editDraft.value().trim(), c = this.owner?.threads.get(this.p.id);
    if (!text || !c) return;
    if (text === c.comment.trim()) return this.stopEdit(cx);
    this.owner.act(["edit", String(c.id), text], cx, () => { this.editing = false; });
  }

  send(cx) {
    const text = this.draft.value().trim(), c = this.owner?.threads.get(this.p.id);
    if (!text || !c) return;
    this.owner.act(["reply", String(c.id), "open", text, "--by", this.owner.me ?? "Reviewer"], cx, () => {
      this.replying = false; this.draft.set_value(""); this.empty = true;
    });
  }

  render(cx) {
    const o = this.owner, c = o?.threads.get(this.p.id);
    if (!c) return div();
    // The tab's r or e key on this thread.
    if (o.request?.id === c.id && cx) {
      const action = o.request.action;
      o.request = null;
      if (!(o.claudeWorking() && c.status === "open")) {
        if (action === "e" && c.status === "open") this.startEdit(c, cx);
        else if (action === "r") { this.replying = true; this.editing = false; this.unfolded = true; cx.timer.after(60, () => this.draft.focus()); }
      }
    }
    const t = theme(), m = o.m, color = commentColor(t, c.status);
    const lines = !c.path ? "the whole branch" : c.first === null ? "the whole file" : c.first === c.last ? `line ${c.first}` : `lines ${c.first}–${c.last}`;
    const current = o.currentThread === c.id, small = Math.max(11, m.size - 2);
    const text = (id, md) => TextView.markdown(id, commentMd(md)).selectable(true).on_selection_change((sel) => { o.copied = sel?.text ?? null; });
    // Claude is on the comments: edits and replies now would come too late for it.
    const late = o.claudeWorking() && c.status === "open", lateTip = "Claude is working on the comments";
    const fresh = o.unread(c), firstNew = c.replies.length - fresh;
    // Resolved and answered threads fold to one line, as in GitLab; a click unfolds them.
    const folded = c.status !== "open" && !this.unfolded && !this.editing && !this.replying;
    const last = c.replies[c.replies.length - 1];
    const head = h_flex().h(24).flex_none().gap(8).items_center()
      .child(div().w(3).h(16).rounded(2).bg(color))
      .child(div().font_semibold().child(`#${c.id}`))
      .child(badge(c.status, color))
      .when(fresh > 0, (e) => e.child(badge(`${fresh} new`, t.accent)))
      .child(div().flex_none().text_size(11).text_color(t.muted).child(lines));
    const card = v_flex().on_mouse_move(() => { o.hover = null; }).w(m.card).rounded(8).border_1().border_color(current ? t.accent : t.border).bg(t.popover).px(12).gap(4)
      .on_mouse_down("left", () => o.markSeen(c.id));
    if (folded) return div().id("thread").w_full().min_w(o.width).flex_none().py(4).pl(c.path ? m.gutters : 14).pr(20).text_size(small)
      .on_size_change((s) => o.heights.set(this.p.key, s.height / zoom()))
      .child(card.id("fold").py(6).cursor_pointer().hover((st) => st.bg(t.hover)).tooltip("Show the thread")
        .on_click((_e, cx) => { this.unfolded = true; o.markSeen(c.id); cx.notify(); })
        .child(head.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted)
          .child(last ? `${last.by}: ${last.text.split("\n")[0]}` : c.comment.split("\n")[0]))
          .child(svg("mods/review/chevron-down.svg").size(14).flex_none().text_color(t.muted))));
    const commitsIn = (text) => [...new Set(text.match(/\b[0-9a-f]{7,40}\b/g) ?? [])]
      .map((sha) => o.commits.findIndex((x) => x.sha.startsWith(sha))).filter((i) => i >= 0);
    return div().id("thread").w_full().min_w(o.width).flex_none().py(6).pl(c.path ? m.gutters : 14).pr(20).text_size(small)
      .on_size_change((s) => o.heights.set(this.p.key, s.height / zoom()))
      .child(card.py(10)
        .child(head.child(div().flex_1())
          .when(this.deleting, (e) => e.child(div().text_size(11).text_color(t.muted).child(`Delete #${c.id} and its replies?`))
            .child(button("delete-yes", "Delete", t, (_e, cx) => { this.deleting = false; o.act(["delete", String(c.id)], cx); }, { color: t.ansi1 }))
            .child(button("delete-no", "Cancel", t, (_e, cx) => { this.deleting = false; cx.notify(); })))
          .when(c.status !== "open", (e) => e.child(iconButton("fold", "chevron-up", t, "Fold", (_e, cx) => { this.unfolded = false; cx.notify(); })))
          .when(!this.deleting && c.status === "open" && !this.editing, (e) => e.child(iconButton("edit", "pencil", t, late ? lateTip : "Edit (e)", (_e, cx) => this.startEdit(c, cx), late)))
          .when(!this.deleting, (e) => e.child(iconButton("delete", "trash", t, late ? lateTip : "Delete", (_e, cx) => {
            if (o.blocked()) return o.say(o.blocked());
            this.deleting = true; cx.notify();
          }, late))))
        .when(Boolean(c.note), (e) => e.child(div().text_color(t.ansi3).child(c.note))
          .child(div().px(8).py(4).rounded(4).bg(t.surface).font_family(mono()).text_color(t.muted)
            .child(TextView.markdown("code", plainMd(c.code.split("\n").slice(0, 4).join("\n"))).selectable(true))))
        .child(this.editing
          ? v_flex().gap(6).flex_none()
            .on_key_down((e, cx) => { if (e.key !== "escape") return; cx.stop_propagation(); this.stopEdit(cx); })
            .child(field(Textarea.new(this.editDraft)))
            .child(h_flex().h(32).gap(8).items_center()
              .child(button("save-edit", o.busy ? "Saving…" : "Save", t, (_e, cx) => this.saveEdit(cx), { solid: true, tip: "Ctrl+Enter", disabled: this.editor.empty || o.busy || late }))
              .child(button("cancel-edit", "Cancel", t, (_e, cx) => this.stopEdit(cx), { tip: "Esc" })))
          : div().w_full().child(text("comment", c.comment)))
        .children(c.replies.map((r, i) => v_flex().mt(6).flex_none().when(i >= firstNew, (e) => e.pl(8).border_l_2().border_color(t.accent))
          .child(h_flex().gap(6).items_center()
            .child(div().font_semibold().text_color(r.by === "Claude" ? t.accent : t.foreground).child(`${r.by}:`))
            .when(i >= firstNew, (e) => e.child(div().text_size(10).text_color(t.accent).child("new"))))
          .child(div().w_full().child(text(`reply-${i}`, r.text)))
          // A commit the reply names: a click shows it.
          .children(commitsIn(r.text).map((k) => h_flex().id(`commit-${i}-${k}`).mt(2).gap(6).items_center().cursor_pointer()
            .text_size(11).text_color(t.accent).rounded(4).px(4).hover((st) => st.bg(t.hover)).tooltip("Show this commit")
            .on_click((_e, cx) => o.pickCommit(k, false, cx))
            .child(`→ ${o.commits[k].sha.slice(0, 10)} ${o.commits[k].subject}`)))))
        .child(this.replying
          ? v_flex().pt(8).gap(6).flex_none()
            .child(field(Textarea.new(this.draft)).on_key_down((e, cx) => {
              if (e.key !== "escape") return;
              this.replying = false; this.draft.blur();
              cx.stop_propagation(); cx.notify();
            }))
            .child(h_flex().h(32).gap(8).items_center()
              .child(button("send", o.busy ? "Saving…" : "Reply", t, (_e, cx) => this.send(cx), { solid: true, tip: "Ctrl+Enter", disabled: this.empty || o.busy || late }))
              .child(button("cancel", "Cancel", t, (_e, cx) => { this.replying = false; this.draft.blur(); cx.notify(); }, { tip: "Esc" })))
          : h_flex().pt(6).h(32).flex_none().gap(8).items_center()
            .child(button("reply", "Reply", t, (_e, cx) => {
              this.unfolded = true;
              if (o.blocked()) return o.say(o.blocked());
              this.replying = true; this.editing = false; cx.notify();
              cx.timer.after(60, () => this.draft.focus());
            }, { disabled: late, tip: late ? lateTip : "Reply (r)" }))
            .child(c.status === "open"
              ? button("resolve", "Resolve", t, (_e, cx) => o.act(["status", String(c.id), "resolved"], cx), { color: t.ansi2, disabled: late, tip: late ? lateTip : null })
              : button("reopen", "Reopen", t, (_e, cx) => o.act(["status", String(c.id), "open"], cx), { color: t.ansi3 }))));
  }
}

/** The box for a new comment on the selected lines. */
export class Composer extends Part {
  init(p, cx) {
    super.init(p);
    this.draft = draftState(this, "Your comment", 4, (cx) => this.save(cx));
    // The benchmark types into it without taking the keyboard.
    if (this.owner?.bench) this.owner.benchDraft = this.draft;
    else cx.timer.after(80, () => this.draft.focus());
  }

  save(cx) {
    const text = this.draft.value().trim();
    if (text) this.owner?.save(text, cx, () => { this.draft.set_value(""); this.empty = true; });
  }

  render() {
    const o = this.owner, s = o?.sel;
    if (!s) return div();
    const t = theme(), m = o.m;
    const lines = s.general ? "the whole branch" : s.whole ? s.path.split("/").pop() : s.first === s.last ? `line ${s.first}` : `lines ${s.first}–${s.last}`;
    return div().id("composer").w_full().min_w(o.width).flex_none().py(6).pl(s.general ? 14 : m.gutters).pr(20).text_size(Math.max(11, m.size - 2))
      .on_size_change((sz) => o.heights.set(this.p.key, sz.height / zoom()))
      .child(v_flex().w(m.card).rounded(8).border_1().border_color(t.accent).bg(t.popover).px(12).py(10).gap(6)
        .on_key_down((e, cx) => {
          if (e.key !== "escape") return;
          this.draft.blur(); o.cancel();
          cx.stop_propagation();
        })
        .child(h_flex().h(24).flex_none().gap(6).items_center()
          .child(div().font_semibold().child(`Comment on ${lines}${s.side === "old" ? " (removed)" : ""}`)))
        .child(field(Textarea.new(this.draft)))
        .child(h_flex().h(32).flex_none().gap(8).items_center()
          .child(button("save", o.busy ? "Saving…" : "Save", t, (_e, cx) => this.save(cx), { solid: true, tip: "Ctrl+Enter", disabled: this.empty || o.busy }))
          .child(button("cancel", "Cancel", t, () => { this.draft.blur(); o.cancel(); }, { tip: "Esc" }))));
  }
}

// Reviewing a branch's commits, like a merge request in GitLab. Two views of one mod:
// - a dialog (opened from the palette, "Review changes"): pick which commits of the focused
//   terminal's branch to review: the whole branch since dev, or from one of its commits on;
// - a tab with props { folder, on, from, branch }: the commits from `from` (excluded) to the
//   checkout's HEAD, their files and the diff, all changes together or one commit at a time.
//   HEAD is read again every few seconds, so commits made during the review show up.
//   Clicking a line number opens a comment box (shift-click extends the lines); comments show
//   as threads under their lines, with replies, Resolve and Reopen (see comments.js).
import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, Scrollbar, Textarea, TextareaState } from "gpui-base";
import { checking, closeOverlay, exec, focused, panes, props, readTextFile, run, settings, spaces, theme, window } from "herdr";
import { KINDS, cli, findCode, listComments } from "./comments.js";

const MOD = "review";
const BASES = ["origin/dev", "origin/main", "origin/master"];
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_COMMITS = 40;
const MAX_ROWS = 40000;
// A file with more diff lines than this starts folded, as in GitLab, so big diffs stay quick to draw.
const FOLD_ROWS = 600;
// Reads write nothing under .git, so they never wake folder watches (as in the Changes panel).
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const SEP = "\x1f";

async function git(args, { cwd, on }) {
  const r = await exec("git", [...READ, ...args], { cwd, on, timeout: 60000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `git ${args[0]} failed`);
  return r.stdout;
}

/** The commit before `sha`, or the empty tree for a root commit. */
async function parentOf(sha, where) {
  return (await git(["rev-parse", "--verify", "--quiet", `${sha}^`], where).catch(() => EMPTY_TREE)).trim();
}

const short = (sha) => sha.slice(0, 10);
const statusColor = (t, status) => (status === "A" ? t.ansi2 : status === "D" ? t.ansi1 : t.ansi3);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The diff was laid out like the Changes panel's: rows 1.8 × the font size, characters 0.64 ×.
const rowHeight = (size) => Math.ceil(size * 1.8), charWidth = (size) => size * 0.64;
// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

/** One row per line of a `git diff`, files as header rows: { kind: "file" | "@" | "+" | "-" | " " | "", ... }. */
function diffRows(text) {
  const rows = [], files = [];
  let file = null, old = 0, next = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = { path: line.replace(/^diff --git a\/.* b\//, ""), status: "M", add: 0, del: 0, row: rows.length };
      files.push(file);
      rows.push({ kind: "file", file });
      continue;
    }
    if (!file) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) { old = +hunk[1]; next = +hunk[2]; rows.push({ kind: "@", text: line }); continue; }
    if (old || next) {
      const kind = line[0], text = untab(line.slice(1)) || " ";
      if (kind === "+") { file.add++; rows.push({ kind, file, new: next++, text }); continue; }
      if (kind === "-") { file.del++; rows.push({ kind, file, old: old++, text }); continue; }
      if (kind === " ") { rows.push({ kind, file, old: old++, new: next++, text }); continue; }
      if (kind === "\\") { rows.push({ kind: "", text: line }); continue; }
    }
    // The extended header before the first hunk: new/deleted file, binary.
    if (line.startsWith("new file mode")) file.status = "A";
    else if (line.startsWith("deleted file mode")) file.status = "D";
    else if (line.startsWith("Binary files")) rows.push({ kind: "", text: "Binary file changed" });
    else if (line.startsWith("+++ ") || line.startsWith("--- ")) { old = next = 0; }
  }
  return { rows, files };
}

/** The repo the dialog is about: the right-clicked tab's (props { tab, space }), else where the
 *  focused terminal is, else the shown tab's or space's folder. */
function location(p) {
  const f = focused();
  const space = spaces().find((s) => (p?.space ? s.id === p.space : s.active));
  const tab = p?.tab ?? f?.tab;
  const pane = !p?.tab && f?.pane ? panes().find((x) => x.pane === f.pane) : null;
  const sibling = panes().find((x) => x.tab === tab && x.cwd);
  const own = pane?.cwd || (!p?.tab && f?.cwd);
  return { cwd: own || sibling?.cwd || space?.folder || null, on: space?.machine ?? null, space: space?.id };
}

// A repo as it's called day to day, as in the Agents panel (my-agents): the folder right under
// ~/Desktop/NeoCargo (so a worktree in <repo>/.claude/worktrees/<key> is its repo), else its own name.
const REPO_NAMES = {
  "consignment-service": "NeoBase",
  "neomatch-service": "NeoMatch",
  "matcher-service": "Matcher",
  "timocom-addon": "TCC",
  "neoup-addon": "NeoUp",
};
function repoName(root) {
  const parts = root.replace(/\/+$/, "").split("/");
  const at = parts.indexOf("NeoCargo");
  const dir = at >= 0 && parts[at - 1] === "Desktop" && parts[at + 1] ? parts[at + 1] : parts[parts.length - 1];
  return REPO_NAMES[dir] ?? dir;
}
/** The tab's title: "Review NeoBase · dev", the branch cut to keep the tab short. */
const tabTitle = (repo, branch) => `Review ${repo} · ${branch.length > 18 ? branch.slice(0, 17) + "…" : branch}`;

export default class Review extends View {
  init(_props, cx) {
    // props() has what tab.new / openOverlay passed; init's argument may not
    const p = props();
    this.handle = cx.focus_handle();
    if (p?.overlay) this.initDialog(cx);
    else this.initTab(p, cx);
  }

  // ---- The dialog: which commits to review ----

  initDialog(cx) {
    this.choices = []; this.selected = 0; this.error = null; this.loading = true;
    this.handle.focus();
    const where = location(props());
    this.space = where.space;
    if (checking()) { this.loading = false; return; }
    if (!where.cwd) { this.error = "No folder: focus a terminal in the repo to review."; this.loading = false; return; }
    cx.spawn(async (cx) => {
      try {
        const root = (await git(["rev-parse", "--show-toplevel"], where)).trim(), at = { cwd: root, on: where.on };
        const branch = (await git(["branch", "--show-current"], at)).trim();
        let base = null, mergeBase = null;
        for (const b of BASES) {
          mergeBase = (await git(["merge-base", "HEAD", b], at).catch(() => "")).trim();
          if (mergeBase) { base = b; break; }
        }
        const log = await git(["log", `--max-count=${MAX_COMMITS}`, `--format=%H${SEP}%s${SEP}%an${SEP}%ar`, ...(mergeBase ? [`${mergeBase}..HEAD`] : ["HEAD"])], at);
        let commits = log.split("\n").filter(Boolean).map((l) => { const [sha, subject, author, when] = l.split(SEP); return { sha, subject, author, when }; });
        // On the base branch itself (or a branch with no own commits) offer its latest commits.
        if (!commits.length) commits = (await git(["log", `--max-count=${MAX_COMMITS}`, `--format=%H${SEP}%s${SEP}%an${SEP}%ar`, "HEAD"], at))
          .split("\n").filter(Boolean).map((l) => { const [sha, subject, author, when] = l.split(SEP); return { sha, subject, author, when }; });
        const own = mergeBase && commits.length && commits[commits.length - 1].sha !== mergeBase && (await git(["rev-list", "--count", `${mergeBase}..HEAD`], at)).trim() !== "0";
        this.repo = { root, on: where.on, branch, name: repoName(root) };
        this.choices = [
          ...(own ? [{ from: mergeBase, title: `Whole branch since ${base.replace("origin/", "")}`, detail: plural(commits.length, "commit") }] : []),
          ...commits.map((c, i) => ({ fromCommit: c.sha, title: c.subject, detail: `${short(c.sha)} · ${c.author} · ${c.when}`, count: i + 1 })),
        ];
      } catch (e) {
        this.error = String(e.message ?? e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  choose(i, cx) {
    const c = this.choices[i], repo = this.repo;
    if (!c || this.opening) return;
    this.opening = true;
    cx.spawn(async (cx) => {
      try {
        const from = c.from ?? await parentOf(c.fromCommit, { cwd: repo.root, on: repo.on });
        closeOverlay(props().overlay);
        run("tab.new", {
          name: tabTitle(repo.name, repo.branch || short(from)),
          ...(this.space ? { space: this.space } : {}),
          mod: MOD,
          props: { folder: repo.root, on: repo.on, from, branch: repo.branch },
        });
      } catch (e) {
        this.error = String(e.message ?? e); this.opening = false; cx.notify();
      }
    });
  }

  renderDialog(t) {
    const close = () => closeOverlay(props().overlay);
    const move = (by, cx) => { this.selected = Math.max(0, Math.min(this.choices.length - 1, this.selected + by)); this.list?.scroll_to_item(this.selected); cx.notify(); };
    const repo = this.repo;
    return v_flex().id("review-dialog").track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") close();
        else if (e.key === "down" || e.key === "j") move(1, cx);
        else if (e.key === "up" || e.key === "k") move(-1, cx);
        else if (e.key === "enter") this.choose(this.selected, cx);
        else return;
        cx.stop_propagation();
      })
      .size_full().min_h(0).p(18).gap(4).bg(t.popover).text_color(t.foreground).text_size(12.5)
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().child("Review changes"))
        .child(div().text_size(11).text_color(t.dim).child("↑↓ · Enter · Esc")))
      .child(div().pb(8).truncate().text_color(t.muted)
        .child(repo ? `${repo.name} · ${repo.branch || "detached HEAD"}` : this.loading ? "Reading the repo…" : ""))
      .when(Boolean(this.error), (e) => e.child(div().text_color(t.ansi1).child(this.error)))
      .when(Boolean(repo) && !this.choices.length && !this.error, (e) => e.child(div().text_color(t.dim).child("No commits to review.")))
      .when(this.choices.length > 0, (e) => e.child(div().pb(2).text_size(11).text_color(t.dim).child("Review from this commit on, up to the latest:")))
      .child(div().id("review-choices").flex_1().min_h(0).overflow_y_scrollbar().children(this.choices.map((c, i) =>
        h_flex().id(`choice-${i}`).h(44).flex_none().px(10).gap(10).items_center().rounded(7).cursor_pointer()
          .when(i === this.selected, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.selected = i; this.choose(i, cx); })
          .child(v_flex().flex_1().min_w(0)
            .child(div().truncate().when(Boolean(c.from), (e) => e.font_semibold()).child(c.title))
            .child(div().truncate().text_size(11).text_color(t.dim).child(c.detail)))
          .when(Boolean(c.count), (e) => e.child(div().flex_none().text_size(11).text_color(t.muted).child(plural(c.count, "commit")))))));
  }

  // ---- The tab: commits, files, the diff and its comment threads ----

  initTab(p, cx) {
    this.where = { cwd: p?.folder, on: p?.on ?? null };
    this.from = p?.from; this.branch = p?.branch;
    this.commits = []; this.shown = null; this.files = []; this.base = []; this.longest = 0; this.gutterChars = 3;
    this.comments = []; this.placed = new Map(); this.diffWidth = 900; this.heights = []; this.unfolded = new Set();
    this.sel = null; this.kind = "change"; this.replyTo = null; this.busy = false;
    this.scroll = ScrollHandle.new();
    this.draft = TextareaState.new({ placeholder: "Your comment", rows: 4 });
    this.replyDraft = TextareaState.new({ placeholder: "Your reply", rows: 4 });
    if (checking() || !this.where.cwd || !this.from) return;
    this.reload(cx);
    cx.spawn(async () => {
      const name = (await git(["config", "user.name"], this.where).catch(() => "")).trim();
      this.me = name.split(/\s+/)[0] || "Reviewer";
    });
    cx.timer.every(3000, (cx) => this.poll(cx));
    // The sticky file name follows the scroll position; redraw only when the file at the top changes.
    cx.timer.every(120, (cx) => {
      if (window()?.visible === false || !this.files.length) return;
      const top = this.topFile();
      if (top?.file !== this.stuck?.file || top?.sticky !== this.stuck?.sticky) cx.notify();
    });
  }

  async close() {
    this.draft?.release(); this.replyDraft?.release(); this.scroll?.release();
  }

  /** Reloads when the checkout moved (a new commit, another branch) or the comments changed. */
  poll(cx) {
    if (this.loading || window()?.visible === false) return;
    cx.spawn(async (cx) => {
      const head = (await git(["rev-parse", "HEAD"], this.where).catch(() => "")).trim();
      const branch = (await git(["branch", "--show-current"], this.where).catch(() => "")).trim();
      if ((head && head !== this.head) || branch !== this.current) return this.reload(cx);
      const raw = this.commentsFile ? await readTextFile(this.commentsFile, { on: this.where.on }).catch(() => null) : null;
      if ((raw ?? "") !== (this.commentsRaw ?? "")) {
        await this.loadComments().catch((e) => { this.error = String(e.message ?? e); });
        cx.notify();
      }
    });
  }

  reload(cx) {
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        this.head = (await git(["rev-parse", "HEAD"], this.where)).trim();
        this.current = (await git(["branch", "--show-current"], this.where)).trim();
        const log = await git(["log", `--format=%H${SEP}%P${SEP}%s${SEP}%an${SEP}%ar`, `${this.from}..${this.head}`], this.where);
        this.commits = log.split("\n").filter(Boolean).map((l) => {
          const [sha, parents, subject, author, when] = l.split(SEP);
          return { sha, parent: parents.split(" ")[0] || EMPTY_TREE, subject, author, when };
        });
        if (this.shown && !this.commits.some((c) => c.sha === this.shown)) this.shown = null;
        await this.loadDiff();
        await this.loadComments();
        this.error = null;
      } catch (e) {
        this.error = String(e.message ?? e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  async loadDiff() {
    const c = this.commits.find((c) => c.sha === this.shown);
    const [a, b] = c ? [c.parent, c.sha] : [this.from, this.head];
    const text = await git(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", a, b], this.where);
    const { rows, files } = diffRows(text);
    this.view = { a, b };
    this.limited = rows.length > MAX_ROWS;
    this.base = rows.slice(0, MAX_ROWS);
    this.files = files.filter((f) => f.row < MAX_ROWS);
    let longest = 0, number = 0;
    for (const r of this.base) {
      if (r.text && r.kind !== "@" && r.text.length > longest) longest = Math.min(r.text.length, 400);
      number = Math.max(number, r.old ?? 0, r.new ?? 0);
    }
    this.longest = longest;
    this.gutterChars = Math.max(3, String(number).length);
    this.sel = null; this.fileTexts = new Map(); this.heights = []; this.unfolded = new Set();
    this.scroll.scroll_to_item(0);
  }

  async loadComments() {
    if (!this.current) { this.comments = []; this.placed = new Map(); return; }
    const { file, entries } = await listComments(this.where);
    this.commentsFile = file;
    this.commentsRaw = (await readTextFile(file, { on: this.where.on }).catch(() => null)) ?? "";
    this.comments = entries;
    await this.placeComments();
  }

  /** The row (an index into this.base) showing `line` of `path` on that side, or -1. */
  anchorRow(path, side, line) {
    const file = this.files.find((f) => f.path === path);
    if (!file) return -1;
    for (let i = file.row + 1; i < this.base.length && this.base[i].kind !== "file"; i++) {
      const r = this.base[i];
      if (side === "new" ? r.new === line && r.kind !== "-" : r.old === line && r.kind !== "+") return i;
    }
    return -1;
  }

  /** Puts each comment of a file in this view under the line it's about: by its commit when this
   *  view shows that commit's side, else by finding its quoted code in the newer side. */
  async placeComments() {
    const placed = new Map(), { a, b } = this.view ?? {};
    const put = (row, c) => placed.set(row, [...(placed.get(row) ?? []), c]);
    for (const c of this.comments) {
      const file = this.files.find((f) => f.path === c.path);
      if (!file) continue;
      let side = null, line = null, note = null;
      if (c.commit && b?.startsWith(c.commit)) { side = "new"; line = c.last; }
      else if (c.commit && a?.startsWith(c.commit)) { side = "old"; line = c.last; }
      else {
        if (!this.fileTexts.has(c.path)) this.fileTexts.set(c.path, await git(["show", `${b}:${c.path}`], this.where).catch(() => ""));
        line = findCode(this.fileTexts.get(c.path), c.code);
        side = "new";
        if (line === null) note = "Outdated: the code it's about has changed since.";
      }
      const row = line === null ? -1 : this.anchorRow(c.path, side, line);
      if (row < 0 && !note) note = `On line ${line}, which this diff doesn't show.`;
      put(row < 0 ? file.row : row, { ...c, note });
    }
    this.placed = placed;
    
  }

  // -- Layout: one block per file; the diff scrolls natively --

  metrics(size) {
    const char = charWidth(size), gutter = Math.ceil(this.gutterChars * char) + 12;
    const gutters = 2 * gutter + 18;
    const card = Math.max(320, Math.min(900, this.diffWidth - gutters - 40));
    return { size, char, gutter, gutters, card, row: rowHeight(size) };
  }

  /** Where file block `i` starts, from the heights the blocks last reported. */
  blockTop(i) {
    let y = 0;
    for (let k = 0; k < i; k++) y += this.heights[k] ?? 0;
    return y;
  }

  /** The file whose part of the diff is at the top, and whether its header scrolled away. */
  topFile() {
    const y = this.scroll.offset().y;
    let found = null, top = 0;
    for (let i = 0; i < this.files.length; i++) {
      if (top > y + 1) break;
      found = { file: this.files[i], sticky: top < y - 1 };
      top += this.heights[i] ?? 0;
    }
    return found;
  }

  /** Puts file `i` at the top. scroll_to_item only scrolls as far as needed, so a file further
   *  down would stop at the bottom edge: go to the end first, then back up to the file. */
  jumpTo(i, cx) {
    if (this.blockTop(i) > this.scroll.offset().y + 1) {
      this.scroll.scroll_to_item(this.files.length - 1);
      cx.timer.after(40, (cx) => { this.scroll.scroll_to_item(i); cx.notify(); });
    } else {
      this.scroll.scroll_to_item(i);
    }
  }

  // -- Writing comments --

  /** A click on a line's numbers: comment on it; shift-click extends the lines of the open box. */
  pick(r, extend, cx) {
    if (!"+- ".includes(r.kind) || !r.kind) return;
    if (this.cannotComment()) { this.note = this.cannotComment(); cx.notify(); return; }
    const side = r.kind === "-" ? "old" : "new", line = side === "old" ? r.old : r.new, path = r.file.path;
    if (extend && this.sel && this.sel.path === path && this.sel.side === side) {
      this.sel = { ...this.sel, first: Math.min(this.sel.first, line), last: Math.max(this.sel.last, line) };
    } else {
      this.sel = { path, side, first: line, last: line };
    }
    this.note = null; this.replyTo = null;
    
    cx.notify();
    cx.timer.after(60, () => this.draft.focus());
  }

  cannotComment() {
    if (!this.current) return "The checkout is on a detached HEAD: check out the branch to comment on it.";
    if (this.branch && this.current !== this.branch) return `The checkout is on ${this.current} now, not ${this.branch}.`;
    return null;
  }

  /** Runs a comments.py command, then shows the comments as the file has them now. */
  act(args, cx, after) {
    if (this.busy) return;
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        await cli(args, this.where);
        after?.();
        await this.loadComments();
      } catch (e) {
        this.note = String(e.message ?? e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  save(cx) {
    const text = this.draft.value().trim(), sel = this.sel;
    if (!sel || !text) return;
    const commit = sel.side === "new" ? this.view.b : this.view.a;
    const lines = sel.first === sel.last ? String(sel.first) : `${sel.first}-${sel.last}`;
    this.act(["add", this.kind, sel.path, lines, "--commit", commit, text], cx, () => {
      this.sel = null; this.draft.set_value(""); 
    });
  }

  cancel(cx) {
    this.sel = null; this.draft.blur(); cx.notify();
  }

  reply(c, cx) {
    const text = this.replyDraft.value().trim();
    if (!text) return;
    this.act(["reply", String(c.id), "open", text, "--by", this.me ?? "Reviewer"], cx, () => {
      this.replyTo = null; this.replyDraft.set_value(""); 
    });
  }

  // -- Drawing --

  button(id, label, t, on_click, { solid = false, color = null } = {}) {
    return div().id(id).h(26).px(10).flex().items_center().flex_none().rounded(6).cursor_pointer().text_size(12)
      .when(solid, (e) => e.bg(t.solid).text_color(t.solid_foreground))
      .when(!solid, (e) => e.border_1().border_color(t.border).text_color(color ?? t.foreground).hover((s) => s.bg(t.hover)))
      .on_click(on_click).child(label);
  }

  badge(text, color) {
    return div().px(6).rounded(4).flex_none().bg(color + "33").text_color(color).text_size(11).font_semibold().child(text);
  }

  statusColor(t, status) {
    return status === "resolved" ? t.ansi2 : status === "answered" ? t.ansi4 : t.ansi3;
  }

  fileHeader(f, t, m, sticky) {
    const parts = f.path.split("/"), name = parts.pop();
    const open = this.comments.filter((c) => c.path === f.path && c.status === "open").length;
    return h_flex().w_full().h(m.row).flex_none().px(10).gap(8).items_center().bg(t.raised).border_t(1).border_color(t.border)
      .when(sticky, (e) => e.border_b(1).shadow_md())
      .text_size(12)
      .child(div().px(5).rounded(4).bg(statusColor(t, f.status) + "33").text_color(statusColor(t, f.status)).font_semibold().child(f.status))
      .child(h_flex().child(div().text_color(t.muted).child(parts.length ? parts.join("/") + "/" : "")).child(div().font_semibold().child(name)))
      .child(div().text_color(t.ansi2).child(`+${f.add}`)).child(div().text_color(t.ansi1).child(`−${f.del}`))
      .when(open > 0, (e) => e.child(this.badge(plural(open, "open comment"), t.ansi3)));
  }

  diffRow(r, i, t, m) {
    if (r.kind === "file") return this.fileHeader(r.file, t, m, false);
    if (r.kind === "@") return div().w_full().h(m.row).flex_none().px(10).truncate().bg(t.ansi4 + "1f").text_color(t.ansi4).child(r.text);
    // Added and removed lines as in GitLab: a tinted line, a stronger tint behind the numbers.
    const tint = r.kind === "+" ? t.ansi2 : r.kind === "-" ? t.ansi1 : null;
    const s = this.sel, side = r.kind === "-" ? "old" : "new", line = side === "old" ? r.old : r.new;
    const selected = s && r.kind && r.file?.path === s.path && s.side === side && line >= s.first && line <= s.last;
    const number = (n) => div().w(m.gutter).flex_none().pr(6).text_right().text_color(tint ?? t.muted).child(n === undefined ? "" : String(n));
    return h_flex().w_full().h(m.row).flex_none().when(Boolean(tint), (e) => e.bg(tint + "26")).when(Boolean(selected), (e) => e.bg(t.accent + "40"))
      .child(h_flex().id(`ln-${i}`).flex_none().h_full().items_center().when(Boolean(tint), (e) => e.bg(tint + "33"))
        .when(Boolean(selected), (e) => e.bg(t.accent + "66"))
        .when(Boolean(r.kind), (e) => e.cursor_pointer().hover((st) => st.bg(t.accent + "55")).on_click((ev, cx) => this.pick(r, ev.modifiers.shift, cx)))
        .child(number(r.old)).child(number(r.new)))
      .child(div().w(18).flex_none().pl(4).text_color(tint ?? t.dim).child(tint ? r.kind : ""))
      .child(div().flex_1().min_w(0).truncate().text_color(r.kind === "" ? t.muted : t.foreground).child(r.text));
  }

  threadRow(c, t, m) {
    const color = this.statusColor(t, c.status), replying = this.replyTo === c.id;
    const lines = c.first === c.last ? `line ${c.first}` : `lines ${c.first}–${c.last}`;
    const text = (value, el = div()) => el.w_full().child(value || " ");
    return div().w_full().flex_none().py(6).pl(m.gutters).pr(20)
      .child(v_flex().w(m.card).rounded(8).border_1().border_color(t.border).border_l(3).bg(t.popover).px(12).py(10).gap(4)
        .child(h_flex().h(24).flex_none().gap(8).items_center()
          .child(div().font_semibold().child(`#${c.id}`))
          .child(this.badge(KINDS[c.kind] ?? c.kind, c.kind === "change" ? t.ansi5 : t.ansi6))
          .child(this.badge(c.status, color))
          .child(div().text_size(11).text_color(t.muted).child(lines)))
        .when(Boolean(c.note), (e) => e.child(text(c.note, div().text_color(t.ansi3)))
          .child(v_flex().px(8).py(4).rounded(4).bg(t.surface).children(c.code.split("\n").slice(0, 4).map((l) => text(l, div().truncate().text_color(t.muted))))))
        .child(text(c.comment))
        .children(c.replies.map((rep) => v_flex().pt(6).flex_none()
          .child(div().font_semibold().text_color(rep.by === "Claude" ? t.accent : t.foreground).child(`${rep.by}:`))
          .child(text(rep.text))))
        .child(replying
          ? v_flex().pt(8).gap(6).flex_none()
            .child(div().on_key_down((e, cx) => {
              if (e.key === "escape") { this.replyTo = null; this.replyDraft.blur(); }
              else if (e.key === "enter" && (e.modifiers.control || e.modifiers.platform)) this.reply(c, cx);
              else return;
              cx.stop_propagation(); cx.notify();
            }).child(Textarea.new(this.replyDraft)))
            .child(h_flex().h(32).gap(8).items_center()
              .child(this.button(`send-${c.id}`, this.busy ? "Saving…" : "Reply", t, (_e, cx) => this.reply(c, cx), { solid: true }))
              .child(this.button(`cancel-${c.id}`, "Cancel", t, (_e, cx) => { this.replyTo = null; this.replyDraft.blur(); cx.notify(); }))
              .child(div().text_size(11).text_color(t.muted).child("Ctrl+Enter replies · Esc cancels")))
          : h_flex().pt(6).h(32).flex_none().gap(8).items_center()
            .child(this.button(`reply-${c.id}`, "Reply", t, (_e, cx) => {
              if (this.cannotComment()) { this.note = this.cannotComment(); cx.notify(); return; }
              this.replyTo = c.id; this.sel = null; this.replyDraft.set_value(""); cx.notify();
              cx.timer.after(60, () => this.replyDraft.focus());
            }))
            .child(c.status === "open"
              ? this.button(`resolve-${c.id}`, "Resolve", t, (_e, cx) => this.act(["status", String(c.id), "resolved"], cx), { color: t.ansi2 })
              : this.button(`reopen-${c.id}`, "Reopen", t, (_e, cx) => this.act(["status", String(c.id), "open"], cx), { color: t.ansi3 }))));
  }

  composerRow(t, m) {
    const s = this.sel, lines = s.first === s.last ? `line ${s.first}` : `lines ${s.first}–${s.last}`;
    const kind = (k) => div().id(`kind-${k}`).h(24).px(9).flex().items_center().rounded(6).cursor_pointer().text_size(12)
      .when(this.kind === k, (e) => e.bg(t.accent + "40").text_color(t.foreground).font_semibold())
      .when(this.kind !== k, (e) => e.text_color(t.muted).hover((st) => st.bg(t.hover)))
      .on_click((_e, cx) => { this.kind = k; cx.notify(); }).child(KINDS[k]);
    return div().w_full().flex_none().py(6).pl(m.gutters).pr(20)
      .child(v_flex().w(m.card).rounded(8).border_1().border_color(t.accent).bg(t.popover).px(12).py(10).gap(6)
        .on_key_down((e, cx) => {
          if (e.key === "escape") this.cancel(cx);
          else if (e.key === "enter" && (e.modifiers.control || e.modifiers.platform)) this.save(cx);
          else return;
          cx.stop_propagation();
        })
        .child(h_flex().h(24).flex_none().gap(6).items_center()
          .child(div().font_semibold().child(`Comment on ${lines}${s.side === "old" ? " (removed)" : ""}`))
          .child(div().flex_1()).child(kind("change")).child(kind("question")))
        .child(div().flex_none().child(Textarea.new(this.draft)))
        .child(h_flex().h(32).flex_none().gap(8).items_center()
          .child(this.button("save-comment", this.busy ? "Saving…" : "Save", t, (_e, cx) => this.save(cx), { solid: true }))
          .child(this.button("cancel-comment", "Cancel", t, (_e, cx) => this.cancel(cx)))
          .child(div().text_size(11).text_color(t.muted).child("Shift-click a line number to extend · Ctrl+Enter saves · Esc cancels"))));
  }

  /** A file's header, its lines, and under them their threads and the open comment box. */
  fileBlock(f, i, t, m, width) {
    const end = this.files[i + 1]?.row ?? this.base.length;
    const folded = end - f.row > FOLD_ROWS && !this.unfolded.has(f.path);
    const composerAt = this.sel?.path === f.path ? this.anchorRow(this.sel.path, this.sel.side, this.sel.last) : -1;
    const rows = [];
    for (let k = f.row; k < (folded ? f.row + 1 : end); k++) {
      rows.push(this.diffRow(this.base[k], k, t, m));
      for (const c of this.placed.get(k) ?? []) rows.push(this.threadRow(c, t, m));
      if (k === composerAt) rows.push(this.composerRow(t, m));
    }
    return v_flex().id(`file-${i}`).flex_none().min_w(width)
      .on_size_change((s, cx) => { this.heights[i] = s.height / (settings().zoom ?? 1); })
      .children(rows)
      .when(folded, (e) => e.child(h_flex().h(m.row * 2).px(14).gap(10).items_center().text_color(t.muted)
        .child(`${end - f.row - 1} diff lines, folded to keep the review quick.`)
        .child(this.button(`unfold-${i}`, "Show them", t, (_e, cx) => { this.unfolded.add(f.path); cx.notify(); }))));
  }

  sideRow(id, selected, t, on_click, ...children) {
    return h_flex().id(id).min_h(28).flex_none().px(8).py(3).gap(8).items_center().rounded(6).cursor_pointer()
      .when(selected, (e) => e.bg(t.accent + "33")).hover((s) => s.bg(selected ? t.accent + "40" : t.hover)).on_click(on_click).children(children);
  }

  renderTab(t) {
    const size = settings().font_size ?? 13;
    if (!this.where.cwd || !this.from) return div().size_full().p(16).bg(t.background).text_color(t.dim).child("Open a review from the palette: Review changes.");
    const m = this.metrics(size), width = Math.max(300, this.longest * m.char + m.gutters + 30, m.gutters + m.card + 30);
    const add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const moved = this.current !== undefined && this.branch && this.current !== this.branch;
    const open = this.comments.filter((c) => c.status === "open").length;
    this.stuck = this.topFile();

    const commits = v_flex().gap(1)
      .child(this.sideRow("all", this.shown === null, t, (_e, cx) => this.show(null, cx),
        div().flex_1().font_semibold().child("All changes"), div().text_size(11).text_color(t.muted).child(plural(this.commits.length, "commit"))))
      .children(this.commits.map((c) => this.sideRow(`c-${c.sha}`, this.shown === c.sha, t, (_e, cx) => this.show(c.sha, cx),
        v_flex().flex_1().min_w(0)
          .child(div().truncate().child(c.subject))
          .child(h_flex().gap(6).text_size(11).child(div().flex_none().text_color(t.accent).child(short(c.sha)))
            .child(div().truncate().text_color(t.muted).child(`${c.author} · ${c.when}`))))));
    const files = v_flex().gap(1).children(this.files.map((f) => {
      const parts = f.path.split("/"), name = parts.pop();
      const count = this.comments.filter((c) => c.path === f.path && c.status === "open").length;
      return this.sideRow(`f-${f.path}`, this.stuck?.file === f, t, (_e, cx) => { this.jumpTo(this.files.indexOf(f), cx); cx.notify(); },
        div().w(12).flex_none().text_size(11).font_semibold().text_color(statusColor(t, f.status)).child(f.status),
        v_flex().flex_1().min_w(0).child(div().truncate().child(name))
          .when(parts.length > 0, (e) => e.child(div().truncate().text_size(11).text_color(t.muted).child(parts.join("/")))),
        ...(count ? [this.badge(String(count), t.ansi3)] : []),
        div().flex_none().text_size(11).text_color(t.ansi2).child(`+${f.add}`), div().flex_none().text_size(11).text_color(t.ansi1).child(`−${f.del}`));
    }));
    const heading = (text) => div().px(8).pt(10).pb(4).text_size(11).font_semibold().text_color(t.foreground).child(text.toUpperCase());
    const notice = this.note || this.error;

    return v_flex().id("review").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(12.5)
      .child(h_flex().h(40).flex_none().px(14).gap(10).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child(repoName(this.where.cwd)))
        .child(div().px(7).py(1).rounded(5).bg(t.accent + "33").text_color(t.accent).font_semibold().child(this.branch || "detached HEAD"))
        .child(div().text_color(t.muted).child(`${plural(this.commits.length, "commit")} since ${short(this.from)}`))
        .child(div().text_color(t.ansi2).font_semibold().child(`+${add}`)).child(div().text_color(t.ansi1).font_semibold().child(`−${del}`))
        .when(open > 0, (e) => e.child(this.badge(plural(open, "open comment"), t.ansi3)))
        .child(div().flex_1())
        .when(this.loading || this.busy, (e) => e.child(div().text_size(11).text_color(t.muted).child(this.busy ? "Saving…" : "Loading…")))
        .child(div().id("refresh").px(8).py(3).rounded(6).border_1().border_color(t.border).text_size(11).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.reload(cx)).child("Refresh")))
      .when(moved, (e) => e.child(div().px(14).py(4).text_size(11).text_color(t.blocked).bg(t.surface)
        .child(`The checkout is now on ${this.current || "a detached HEAD"}: this shows its commits, not ${this.branch}'s.`)))
      .when(Boolean(notice), (e) => e.child(div().px(14).py(4).text_size(11).text_color(t.ansi1).child(notice)))
      .child(h_flex().flex_1().min_h(0)
        .child(div().w(320).flex_none().h_full().relative().border_r(1).border_color(t.border).bg(t.surface)
          .child(v_flex().id("review-side").absolute().inset_0().overflow_y_scroll().p(6)
            .child(heading("Commits")).child(commits)
            .child(heading(this.shown ? "Files in this commit" : "Files")).child(files))
          .child(Scrollbar.vertical("review-side").absolute().inset_0()))
        .child(div().id("review-diff-area").flex_1().min_w(0).h_full().relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
          .on_size_change((s, cx) => {
            const w = s.width / (settings().zoom ?? 1);
            if (Math.abs(w - this.diffWidth) > 1) { this.diffWidth = w; cx.notify(); }
          })
          .child(v_flex().id("review-diff").size_full().overflow_scroll().track_scroll(this.scroll)
            .children(this.files.map((f, i) => this.fileBlock(f, i, t, m, width))))
          .child(Scrollbar.new("review-diff").absolute().inset_0())
          .when(Boolean(this.stuck?.sticky), (e) => e.child(div().absolute().top(0).left(0).right(0).child(this.fileHeader(this.stuck.file, t, m, true))))
          .when(!this.files.length && !this.loading, (e) => e.child(div().absolute().top(10).px(14).text_color(t.dim).child("No changes.")))
          .when(this.limited, (e) => e.child(div().absolute().bottom(6).right(16).text_size(11).text_color(t.dim).child(`Showing the first ${MAX_ROWS} lines`)))));
  }

  show(sha, cx) {
    if (this.shown === sha) return;
    this.shown = sha; this.loading = true;
    cx.spawn(async (cx) => {
      try { await this.loadDiff(); await this.placeComments(); this.error = null; }
      catch (e) { this.error = String(e.message ?? e); }
      finally { this.loading = false; cx.notify(); }
    });
    cx.notify();
  }

  render() {
    const t = theme();
    return props()?.overlay ? this.renderDialog(t) : this.renderTab(t);
  }
}

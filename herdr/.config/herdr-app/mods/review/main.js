// Reviewing a branch's commits, like a merge request in GitLab. Two views of one mod:
// - a dialog (opened from the palette, "Review changes"): pick which commits of the focused
//   terminal's branch to review: the whole branch since dev, or from one of its commits on;
// - a tab with props { folder, on, from, branch }: the commits from `from` (excluded) to the
//   checkout's HEAD, their files and the diff, all changes together or one commit at a time.
//   HEAD is read again every few seconds, so commits made during the review show up.
//   Clicking a line number opens a comment box (shift-click extends the lines); comments show
//   as threads under their lines, with replies, Resolve and Reopen (see comments.js).
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, ScrollHandle, Scrollbar } from "gpui-base";
import { checking, closeOverlay, exec, focused, home, panes, props, readTextFile, run, settings, spaces, theme, window } from "herdr";
import { cli, findCode, listComments } from "./comments.js";
import { Chunk, Composer, OWNERS, Thread, badge, fileColor, plural } from "./parts.js";

const MOD = "review";
// Errors and slow redraws (over 30 ms) go to data/review.log, to find out what went wrong.
import * as fs from "fs/promises";
const perfLines = [];
let perfQueued = false;
const now = () => (globalThis.performance?.now ? performance.now() : Date.now());
function perfLog(line) {
  perfLines.push(`${new Date().toISOString().slice(11, 23)} ${line}`);
  if (perfLines.length > 3000) perfLines.splice(0, 1000);
  if (perfQueued) return;
  perfQueued = true;
  Promise.resolve().then(() => fs.writeFile(`${home()}/.config/herdr-app/data/review.log`, perfLines.join("\n") + "\n"))
    .catch((e) => perfLines.push(`log write failed: ${e}`)).finally(() => { perfQueued = false; });
}
const BASES = ["origin/dev", "origin/main", "origin/master"];
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_COMMITS = 40;
const MAX_ROWS = 40000;
// A file with more diff lines than this starts folded, as in GitLab, so big diffs stay quick to draw.
const FOLD_ROWS = 600;
// Diff lines per nested view: few enough that a jump to a line lands close to it.
const CHUNK = 16;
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
  // The diff is a list of nested views (parts.js): chunks of up to CHUNK lines, a thread under the
  // line it's about, the comment box under the selected lines. Data changes mark the tab dirty; a
  // short timer then rebuilds the list (only the tab may create its parts) and redraws.

  initTab(p, cx) {
    this.where = { cwd: p?.folder, on: p?.on ?? null };
    this.from = p?.from; this.branch = p?.branch;
    this.commits = []; this.shown = null; this.files = []; this.base = []; this.longest = 0; this.gutterChars = 3;
    this.comments = []; this.placed = new Map(); this.threads = new Map(); this.diffWidth = 900; this.unfolded = new Set();
    this.parts = []; this.partByKey = new Map(); this.entities = new Map(); this.heights = new Map(); this.seq = 0; this.diffSeq = 0;
    this.sel = null; this.busy = false; this.search = { open: false, query: "", matches: [], at: -1 };
    this.key = `review-${Math.random().toString(36).slice(2)}`;
    OWNERS.set(this.key, this);
    this.scroll = ScrollHandle.new();
    this.searchInput = InputState.new({ placeholder: "Find in the diff" });
    this.searchInput.on("change", () => { this.searchTyped = Date.now(); });
    this.searchInput.on("submit", (_e, cx) => this.step(1, cx));
    if (checking() || !this.where.cwd || !this.from) return;
    this.reload(cx);
    cx.spawn(async () => {
      const name = (await git(["config", "user.name"], this.where).catch(() => "")).trim();
      this.me = name.split(/\s+/)[0] || "Reviewer";
    });
    cx.timer.every(3000, (cx) => this.poll(cx));
    let ticks = 0;
    cx.timer.every(50, (cx) => {
      if (this.searchTyped && Date.now() - this.searchTyped > 150) { this.searchTyped = 0; this.find(this.searchInput.value(), cx); }
      if (this.dirty) { this.rebuild(cx); cx.notify(); return; }
      // The sticky file name follows the scroll position; redraw only when the file at the top changes.
      if (++ticks % 3 || window()?.visible === false || !this.parts.length) return;
      const top = this.topFile();
      if (top?.file !== this.stuck?.file || top?.sticky !== this.stuck?.sticky) cx.notify();
    });
  }

  async close() {
    for (const e of this.entities.values()) e.release();
    this.scroll?.release(); this.searchInput?.release();
    OWNERS.delete(this.key);
  }

  /** Marks what needs drawing again; the 50 ms timer rebuilds. `files`: paths whose chunks redraw. */
  invalidate({ all = false, files = [], threads = false } = {}) {
    this.dirty = true;
    this.redraw ??= { all: false, files: new Set(), threads: false };
    this.redraw.all ||= all; this.redraw.threads ||= threads;
    for (const f of files) if (f) this.redraw.files.add(f);
  }

  say(text) { this.note = text; this.invalidate(); }

  /** Reloads when the checkout moved (a new commit, another branch) or the comments changed. */
  poll(cx) {
    if (this.loading || window()?.visible === false) return;
    cx.spawn(async () => {
      const head = (await git(["rev-parse", "HEAD"], this.where).catch(() => "")).trim();
      const branch = (await git(["branch", "--show-current"], this.where).catch(() => "")).trim();
      if ((head && head !== this.head) || branch !== this.current) return this.reload();
      const raw = this.commentsFile ? await readTextFile(this.commentsFile, { on: this.where.on }).catch(() => null) : null;
      if ((raw ?? "") !== (this.commentsRaw ?? "")) await this.loadComments().catch((e) => this.say(String(e.message ?? e)));
    });
  }

  reload(cx) {
    this.loading = true; this.invalidate();
    const run = async () => {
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
        this.loading = false; this.invalidate();
      }
    };
    if (cx) cx.spawn(run); else return run();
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
    this.sel = null; this.fileTexts = new Map(); this.unfolded = new Set(); this.diffSeq++;
    this.search.matches = []; this.search.at = -1;
    if (this.search.query) this.find(this.search.query);
    this.invalidate({ all: true });
    this.scroll.scroll_to_item(0);
  }

  async loadComments() {
    if (!this.current) { this.comments = []; this.placed = new Map(); this.threads = new Map(); this.invalidate({ threads: true }); return; }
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
    const placed = new Map(), threads = new Map(), { a, b } = this.view ?? {};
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
      const at = row < 0 ? file.row : row;
      placed.set(at, [...(placed.get(at) ?? []), c.id]);
      threads.set(c.id, { ...c, note, row: at });
    }
    this.placed = placed; this.threads = threads;
    this.invalidate({ threads: true });
  }

  // -- The parts of the diff --

  metrics(size) {
    const char = charWidth(size), gutter = Math.ceil(this.gutterChars * char) + 12;
    const gutters = 2 * gutter + 18;
    const card = Math.max(320, Math.min(900, this.diffWidth - gutters - 40));
    return { size, char, gutter, gutters, card, row: rowHeight(size) };
  }

  /** The parts in order: { key, kind, file, start, end, folded?, id? }. */
  partList() {
    const list = [], composerAt = this.sel ? this.anchorRow(this.sel.path, this.sel.side, this.sel.last) : -1;
    this.files.forEach((f, i) => {
      const end = this.files[i + 1]?.row ?? this.base.length;
      if (end - f.row > FOLD_ROWS && !this.unfolded.has(f.path)) {
        list.push({ key: `${this.diffSeq}:${f.row}:folded`, kind: "chunk", file: f, start: f.row, end: f.row + 1, folded: end - f.row - 1 });
        return;
      }
      let start = f.row;
      for (let k = f.row; k < end; k++) {
        const after = [...(this.placed.get(k) ?? []).map((id) => ({ key: `t:${id}`, kind: "thread", file: f, id }))];
        if (k === composerAt) after.push({ key: "composer", kind: "composer", file: f });
        if (k + 1 - start >= CHUNK || after.length || k === end - 1) {
          list.push({ key: `${this.diffSeq}:${start}-${k + 1}`, kind: "chunk", file: f, start, end: k + 1 });
          list.push(...after);
          start = k + 1;
        }
      }
    });
    return list;
  }

  /** Makes the nested views for the current parts, reusing those whose key stays. */
  rebuild(cx) {
    const redraw = this.redraw ?? { all: false, files: new Set(), threads: false };
    this.dirty = false; this.redraw = null;
    const parts = this.partList(), keep = new Set(parts.map((p) => p.key));
    for (const [key, entity] of this.entities) if (!keep.has(key)) { entity.release(); this.entities.delete(key); this.heights.delete(key); }
    for (const part of parts) {
      const props = { owner: this.key, key: part.key, id: part.id };
      const existing = this.entities.get(part.key);
      if (!existing) {
        this.entities.set(part.key, cx.new(part.kind === "chunk" ? Chunk : part.kind === "thread" ? Thread : Composer, props));
      } else if (redraw.all || part.kind === "composer" || (part.kind === "thread" && redraw.threads) || redraw.files.has(part.file.path)) {
        existing.set_props({ ...props, v: ++this.seq });
      }
      part.entity = this.entities.get(part.key);
    }
    this.parts = parts;
    this.partByKey = new Map(parts.map((p) => [p.key, p]));
  }

  partHeight(part) {
    if (part.kind === "chunk") return (part.end - part.start) * this.m.row + (part.folded ? this.m.row * 2 : 0);
    return this.heights.get(part.key) ?? 120;
  }

  /** The part's distance from the top of the diff. */
  partTop(index) {
    let y = 0;
    for (let k = 0; k < index; k++) y += this.partHeight(this.parts[k]);
    return y;
  }

  /** The file whose part of the diff is at the top, and whether its header scrolled away. */
  topFile() {
    const y = this.scroll.offset().y;
    let top = 0, found = null;
    for (const part of this.parts) {
      if (top > y + 1) break;
      if (part.kind === "chunk" && part.start === part.file.row) found = { file: part.file, sticky: top < y - 1 };
      top += this.partHeight(part);
    }
    return found;
  }

  /** Puts part `index` at the top. scroll_to_item only scrolls as far as needed, so a part further
   *  down would stop at the bottom edge: go to the end first, then back up to it. */
  jumpTo(index, cx) {
    if (index < 0 || index >= this.parts.length) return;
    if (this.partTop(index) > this.scroll.offset().y + 1) {
      this.scroll.scroll_to_item(this.parts.length - 1);
      cx.timer.after(40, (cx) => { this.scroll.scroll_to_item(index); cx.notify(); });
    } else {
      this.scroll.scroll_to_item(index);
    }
  }

  /** The part that shows base row `row`. */
  partOfRow(row) {
    return this.parts.findIndex((p) => p.kind === "chunk" && row >= p.start && row < p.end);
  }

  unfold(path) { this.unfolded.add(path); this.invalidate({ files: [path] }); }

  // -- Moving through comments and search matches --

  /** The next (by 1) or previous (by -1) thread from the scroll position. */
  stepThread(by, cx) {
    const y = this.scroll.offset().y, list = [];
    let top = 0;
    this.parts.forEach((p, i) => { if (p.kind === "thread") list.push({ i, top, id: p.id }); top += this.partHeight(p); });
    if (!list.length) return;
    const next = by > 0 ? list.find((x) => x.top > y + 2) ?? list[0] : [...list].reverse().find((x) => x.top < y - 2) ?? list[list.length - 1];
    this.currentThread = next.id;
    this.invalidate({ threads: true });
    this.jumpTo(next.i, cx);
  }

  openSearch(cx) {
    this.search.open = true;
    this.invalidate();
    cx.notify();
    cx.timer.after(40, () => this.searchInput.focus());
  }

  closeSearch(cx) {
    const files = this.matchFiles();
    this.search = { open: false, query: "", matches: [], at: -1 };
    this.searchInput.set_value(""); this.searchInput.blur(); this.handle.focus();
    this.invalidate({ files });
    cx.notify();
  }

  matchFiles() {
    return [...new Set(this.search.matches.map((k) => this.base[k]?.file?.path))];
  }

  /** Finds the query in the diff's lines and goes to the first match from the top. */
  find(query, cx) {
    const before = this.matchFiles(), q = query.trim().toLowerCase();
    this.search.query = query;
    this.search.matches = q ? this.base.flatMap((r, k) => (r.text && r.kind !== "@" && r.text.toLowerCase().includes(q) ? [k] : [])) : [];
    this.search.set = new Set(this.search.matches);
    this.search.at = -1;
    this.invalidate({ files: [...before, ...this.matchFiles()] });
    if (cx && this.search.matches.length) this.step(1, cx);
  }

  step(by, cx) {
    const s = this.search, n = s.matches.length;
    if (!n) return;
    const was = s.matches[s.at];
    s.at = s.at < 0 ? 0 : (s.at + by + n) % n;
    const row = s.matches[s.at], path = this.base[row].file.path;
    if (!this.unfolded.has(path)) this.unfolded.add(path);
    this.invalidate({ files: [path, this.base[was]?.file?.path] });
    // The parts change with the unfolding: jump once they're rebuilt.
    cx.timer.after(70, (cx) => { this.jumpTo(this.partOfRow(row), cx); cx.notify(); });
    cx.notify();
  }

  // -- Writing comments --

  /** A press on a line's numbers: comment on it; with shift, extend the lines of the open box. */
  pick(row, extend) {
    const r = this.base[row];
    if (!r || !r.kind || !"+- ".includes(r.kind)) return;
    if (this.blocked()) return this.say(this.blocked());
    const side = r.kind === "-" ? "old" : "new", line = side === "old" ? r.old : r.new, path = r.file.path;
    const before = this.sel?.path;
    if (extend && this.sel && this.sel.path === path && this.sel.side === side) {
      this.sel = { ...this.sel, first: Math.min(this.sel.first, line), last: Math.max(this.sel.last, line) };
    } else {
      this.sel = { path, side, first: line, last: line };
    }
    this.note = null;
    this.invalidate({ files: [before, path] });
  }

  cancel() {
    const path = this.sel?.path;
    this.sel = null;
    this.invalidate({ files: [path] });
  }

  blocked() {
    if (!this.current) return "The checkout is on a detached HEAD: check out the branch to comment on it.";
    if (this.branch && this.current !== this.branch) return `The checkout is on ${this.current} now, not ${this.branch}.`;
    return null;
  }

  /** Runs a comments.py command, then shows the comments as the file has them now. */
  act(args, cx, after) {
    if (this.busy) return;
    this.busy = true; this.note = null; this.invalidate();
    cx.spawn(async () => {
      try {
        await cli(args, this.where);
        after?.();
        await this.loadComments();
      } catch (e) {
        this.note = String(e.message ?? e);
      } finally {
        this.busy = false; this.invalidate();
      }
    });
  }

  save(text, kind, cx, done) {
    const sel = this.sel;
    if (!sel) return;
    const commit = sel.side === "new" ? this.view.b : this.view.a;
    const lines = sel.first === sel.last ? String(sel.first) : `${sel.first}-${sel.last}`;
    this.act(["add", kind, sel.path, lines, "--commit", commit, text], cx, () => { done(); this.cancel(); });
  }

  // -- Drawing --

  fileHeader(f, t, m, sticky) {
    const parts = f.path.split("/"), name = parts.pop();
    const open = this.comments.filter((c) => c.path === f.path && c.status === "open").length;
    return h_flex().w_full().h(m.row).flex_none().px(10).gap(8).items_center().bg(t.raised).border_t(1).border_color(t.border)
      .when(sticky, (e) => e.border_b(1).shadow_md())
      .text_size(12)
      .child(div().px(5).rounded(4).bg(fileColor(t, f.status) + "33").text_color(fileColor(t, f.status)).font_semibold().child(f.status))
      .child(h_flex().child(div().text_color(t.muted).child(parts.length ? parts.join("/") + "/" : "")).child(div().font_semibold().child(name)))
      .child(div().text_color(t.ansi2).child(`+${f.add}`)).child(div().text_color(t.ansi1).child(`−${f.del}`))
      .when(open > 0, (e) => e.child(badge(plural(open, "open comment"), t.ansi3)));
  }

  /** One diff row, drawn by a Chunk (no handlers: the chunk takes the presses). */
  lineRow(r, k, t, m) {
    if (r.kind === "file") return this.fileHeader(r.file, t, m, false);
    const found = this.search.set?.has(k), current = found && this.search.matches[this.search.at] === k;
    const mark = (e) => e.when(Boolean(found), (x) => x.bg(t.ansi3 + (current ? "77" : "33")));
    if (r.kind === "@") return mark(div().w_full().h(m.row).flex_none().px(10).truncate().bg(t.ansi4 + "1f").text_color(t.ansi4)).child(r.text);
    // Added and removed lines as in GitLab: a tinted line, a stronger tint behind the numbers.
    const tint = r.kind === "+" ? t.ansi2 : r.kind === "-" ? t.ansi1 : null;
    const s = this.sel, side = r.kind === "-" ? "old" : "new", line = side === "old" ? r.old : r.new;
    const selected = s && r.kind && r.file?.path === s.path && s.side === side && line >= s.first && line <= s.last;
    const number = (n) => div().w(m.gutter).flex_none().pr(6).text_right().text_color(tint ?? t.muted).child(n === undefined ? "" : String(n));
    return h_flex().w_full().h(m.row).flex_none().when(Boolean(tint), (e) => e.bg(tint + "26")).when(Boolean(selected), (e) => e.bg(t.accent + "40"))
      .child(h_flex().flex_none().h_full().items_center().when(Boolean(r.kind), (e) => e.cursor_pointer())
        .when(Boolean(tint), (e) => e.bg(tint + "33")).when(Boolean(selected), (e) => e.bg(t.accent + "66"))
        .child(number(r.old)).child(number(r.new)))
      .child(div().w(18).flex_none().pl(4).text_color(tint ?? t.dim).child(tint ? r.kind : ""))
      .child(mark(div().flex_1().min_w(0).truncate().text_color(r.kind === "" ? t.muted : t.foreground)).child(r.text));
  }

  sideRow(id, selected, t, on_click, ...children) {
    return h_flex().id(id).min_h(28).flex_none().px(8).py(3).gap(8).items_center().rounded(6).cursor_pointer()
      .when(selected, (e) => e.bg(t.accent + "33")).hover((s) => s.bg(selected ? t.accent + "40" : t.hover)).on_click(on_click).children(children);
  }

  show(sha, cx) {
    if (this.shown === sha) return;
    this.shown = sha; this.loading = true;
    cx.spawn(async () => {
      try { await this.loadDiff(); await this.placeComments(); this.error = null; }
      catch (e) { this.error = String(e.message ?? e); }
      finally { this.loading = false; this.invalidate(); }
    });
    cx.notify();
  }

  renderTab(t) {
    const size = settings().font_size ?? 13;
    if (!this.where.cwd || !this.from) return div().size_full().p(16).bg(t.background).text_color(t.dim).child("Open a review from the palette: Review changes.");
    const m = this.metrics(size), width = Math.max(300, this.longest * m.char + m.gutters + 30, m.gutters + m.card + 30);
    if (JSON.stringify(m) !== JSON.stringify(this.m) || width !== this.width) { this.m = m; this.width = width; this.invalidate({ all: true }); }
    const add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const moved = this.current !== undefined && this.branch && this.current !== this.branch;
    const open = this.comments.filter((c) => c.status === "open").length;
    const threadCount = this.parts.filter((p) => p.kind === "thread").length;
    this.stuck = this.parts.length ? this.topFile() : null;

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
      return this.sideRow(`f-${f.path}`, this.stuck?.file === f, t, (_e, cx) => { this.jumpTo(this.parts.findIndex((p) => p.file === f), cx); cx.notify(); },
        div().w(12).flex_none().text_size(11).font_semibold().text_color(fileColor(t, f.status)).child(f.status),
        v_flex().flex_1().min_w(0).child(div().truncate().child(name))
          .when(parts.length > 0, (e) => e.child(div().truncate().text_size(11).text_color(t.muted).child(parts.join("/")))),
        ...(count ? [badge(String(count), t.ansi3)] : []),
        div().flex_none().text_size(11).text_color(t.ansi2).child(`+${f.add}`), div().flex_none().text_size(11).text_color(t.ansi1).child(`−${f.del}`));
    }));
    const heading = (text) => div().px(8).pt(10).pb(4).text_size(11).font_semibold().text_color(t.foreground).child(text.toUpperCase());
    const notice = this.note || this.error, s = this.search;
    const icon = (id, label, on_click) => div().id(id).w(26).h(26).flex().items_center().justify_center().rounded(6).border_1().border_color(t.border)
      .cursor_pointer().hover((st) => st.bg(t.hover)).on_click(on_click).child(label);

    return v_flex().id("review").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(12.5)
      .track_focus(this.handle)
      .on_mouse_down("left", () => this.handle.focus())
      .on_key_down((e, cx) => {
        if (e.key === "f" && (e.modifiers.control || e.modifiers.platform)) this.openSearch(cx);
        else if (e.key === "escape" && s.open) this.closeSearch(cx);
        else return;
        cx.stop_propagation();
      })
      .child(h_flex().h(40).flex_none().px(14).gap(10).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child(repoName(this.where.cwd)))
        .child(div().px(7).py(1).rounded(5).bg(t.accent + "33").text_color(t.accent).font_semibold().child(this.branch || "detached HEAD"))
        .child(div().text_color(t.muted).child(`${plural(this.commits.length, "commit")} since ${short(this.from)}`))
        .child(div().text_color(t.ansi2).font_semibold().child(`+${add}`)).child(div().text_color(t.ansi1).font_semibold().child(`−${del}`))
        .when(open > 0, (e) => e.child(badge(plural(open, "open comment"), t.ansi3)))
        .child(div().flex_1())
        .when(this.loading || this.busy, (e) => e.child(div().text_size(11).text_color(t.muted).child(this.busy ? "Saving…" : "Loading…")))
        .when(threadCount > 0, (e) => e.child(h_flex().gap(4).items_center()
          .child(div().text_size(11).text_color(t.muted).child(plural(threadCount, "comment")))
          .child(icon("prev-comment", "↑", (_e, cx) => this.stepThread(-1, cx)))
          .child(icon("next-comment", "↓", (_e, cx) => this.stepThread(1, cx)))))
        .child(icon("find", "⌕", (_e, cx) => (s.open ? this.closeSearch(cx) : this.openSearch(cx))))
        .child(div().id("refresh").px(8).py(3).rounded(6).border_1().border_color(t.border).text_size(11).text_color(t.foreground).cursor_pointer().hover((st) => st.bg(t.hover))
          .on_click((_e, cx) => this.reload(cx)).child("Refresh")))
      .when(s.open, (e) => e.child(h_flex().h(38).flex_none().px(14).gap(8).items_center().border_b(1).border_color(t.border).bg(t.surface)
        .child(div().w(320).h(28).px(8).flex().items_center().rounded(6).border_1().border_color(t.accent)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_key_down((ev, cx) => {
            if (ev.key === "enter" && ev.modifiers.shift) { this.step(-1, cx); cx.stop_propagation(); }
            else if (ev.key === "escape") { this.closeSearch(cx); cx.stop_propagation(); }
          })
          .child(Input.new(this.searchInput).h_full().text_size(12).text_color(t.foreground)))
        .child(div().text_size(11).text_color(s.matches.length || !s.query ? t.muted : t.ansi1)
          .child(s.query ? (s.matches.length ? `${s.at + 1} of ${s.matches.length}` : "No matches") : ""))
        .child(icon("prev-match", "↑", (_e, cx) => this.step(-1, cx)))
        .child(icon("next-match", "↓", (_e, cx) => this.step(1, cx)))
        .child(div().text_size(11).text_color(t.muted).child("Enter next · Shift+Enter previous · Esc closes"))))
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
          .on_size_change((sz, cx) => {
            const w = sz.width / (settings().zoom ?? 1);
            if (Math.abs(w - this.diffWidth) > 1) { this.diffWidth = w; cx.notify(); }
          })
          .child(v_flex().id("review-diff").size_full().overflow_scroll().track_scroll(this.scroll).children(this.parts.map((p) => p.entity)))
          .child(Scrollbar.new("review-diff").absolute().inset_0())
          .when(Boolean(this.stuck?.sticky), (e) => e.child(div().absolute().top(0).left(0).right(0).child(this.fileHeader(this.stuck.file, t, m, true))))
          .when(!this.files.length && !this.loading, (e) => e.child(div().absolute().top(10).px(14).text_color(t.dim).child("No changes.")))
          .when(this.limited, (e) => e.child(div().absolute().bottom(6).right(16).text_size(11).text_color(t.dim).child(`Showing the first ${MAX_ROWS} lines`)))));
  }

  render() {
    const t = theme(), start = now();
    try {
      return props()?.overlay ? this.renderDialog(t) : this.renderTab(t);
    } catch (e) {
      perfLog(`ERROR ${e.message}\n${e.stack}`);
      throw e;
    } finally {
      const ms = now() - start;
      if (ms > 30) perfLog(`slow redraw: ${ms.toFixed(1)} ms, ${this.parts?.length ?? 0} parts`);
    }
  }
}

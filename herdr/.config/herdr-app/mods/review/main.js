// Reviewing a branch's commits, like a merge request in GitLab. Two views of one mod:
// - a small dialog (the palette's or the tab menu's "Review changes"): finds the agent session of
//   the focused terminal (or the right-clicked tab), its repo and the branches it changed something
//   on (`task branches`, from what Claude's `task hook` records), and opens the review tab for one
//   of them: straight away if there's one, else after a pick, the one it's on now first;
// - a tab with props { folder, on, branch }: the branch's commits since dev (on dev itself, its
//   latest commits), their files and the diff of the chosen commits: by default the whole branch
//   (on dev: the unpushed commits, else the latest one); a click picks one commit, Shift+click a
//   range. HEAD is read again every few seconds, so commits made during the review show up.
//   Clicking a line number opens a comment box (shift-click extends the lines); comments show
//   as threads under their lines, with replies, Resolve and Reopen (see comments.js).
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, ScrollHandle, Scrollbar, TextView } from "gpui-base";
import { agents, checking, closeOverlay, exec, focused, home, openOverlay, panes, props, readTextFile, run, settings, spaces, terminals, theme, window } from "herdr";
import { benchTyping } from "./bench.js";
import { cli, findCode, listComments } from "./comments.js";
import { depsBar, loadDeps } from "./deps.js";
import { Colorer } from "./highlight.js";
import { Chunk, Composer, OWNERS, TYPING, Thread, trackTyping, badge, fileColor, mono, plainMd, plural } from "./parts.js";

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
// Sending the comments to Claude: the command it gets, and which session got them last, per checkout and branch.
const COMMAND = "/review-comments";
// Which session got them last, and HEAD when they went out (for "new since sent"), per checkout and branch.
const TARGETS = () => `${home()}/.config/herdr-app/data/review-targets.json`;
const ROUNDS = () => `${home()}/.config/herdr-app/data/review-rounds.json`;
// How many replies of each comment were seen, by "<comments file>|<id>": more are new.
const SEEN = () => `${home()}/.config/herdr-app/data/review-seen.json`;
const BUSY = new Set(["working", "blocked"]);
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
// On dev, its latest commits to choose from; on a branch, all its own (up to MAX_BRANCH).
const MAX_COMMITS = 40;
const MAX_BRANCH = 300;
const MAX_ROWS = 40000;
// A file with more diff lines than this starts folded, as in GitLab, so big diffs stay quick to draw.
const FOLD_ROWS = 600;
// Diff lines per nested view. Text can be selected within one view, so not too few; a redraw
// (a search match, a picked line) redraws its whole view, so not too many.
const CHUNK = 48;
// A jump puts this many lines above its target: one under the sticky file name, two to read.
const LEAD = 3;
// Reads write nothing under .git, so they never wake folder watches (as in the Changes panel).
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];
const SEP = "\x1f";

async function git(args, { cwd, on }) {
  const r = await exec("git", [...READ, ...args], { cwd, on, timeout: 60000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `git ${args[0]} failed`);
  return r.stdout;
}

const short = (sha) => sha.slice(0, 10);

/** Where line `line` of a file is after the changes of a `git diff -U0` of it: shifted by the lines
 *  added and removed above it; a changed line goes to the start of what replaced it. */
function movedLine(diff, line) {
  let shift = 0;
  for (const h of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const oldCount = h[2] === undefined ? 1 : +h[2], newCount = h[4] === undefined ? 1 : +h[4];
    // A count of 0 names the line before the change.
    const oldStart = oldCount ? +h[1] : +h[1] + 1, newStart = newCount ? +h[3] : +h[3] + 1;
    if (line < oldStart) break;
    if (line < oldStart + oldCount) return Math.max(1, newStart);
    shift = newStart + newCount - (oldStart + oldCount);
  }
  return Math.max(1, line + shift);
}

// The diff was laid out like the Changes panel's: rows 1.8 × the font size, characters 0.64 ×.
// A row is whole screen pixels: the code text rounds each line to them, the row tints don't, so at
// a zoom like 1.1 (a 25 px row is 27.5) the text drifted half a pixel a line below its tint.
const rowHeight = (size, zoom = settings().zoom ?? 1) => Math.ceil(size * 1.8 * zoom) / zoom;
const charWidth = (size) => size * 0.64;
// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

// Lines a click on an expand arrow shows, as in GitLab.
const EXPAND = 20;

/** One row per line of a `git diff`, files as header rows: { kind: "file" | "@" | "+" | "-" | " " | "" | "more", ... }.
 *  A hunk row (@) knows where its hunk starts; a changed file ends with a "more" row, to show the
 *  lines after its last hunk. */
function diffRows(text) {
  const rows = [], files = [];
  let file = null, old = 0, next = 0;
  const end = () => { if (file?.status === "M" && file.hunks) rows.push({ kind: "more", file }); };
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      end();
      // The previous file's last hunk ends here: its counters would read this file's ---/+++ lines as code.
      old = next = 0;
      file = { path: line.replace(/^diff --git a\/.* b\//, ""), status: "M", add: 0, del: 0, row: rows.length };
      files.push(file);
      rows.push({ kind: "file", file });
      continue;
    }
    if (!file) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) {
      old = +hunk[1]; next = +hunk[2]; file.hunks = (file.hunks ?? 0) + 1;
      rows.push({ kind: "@", text: line, file, old, new: next });
      continue;
    }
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
  end();
  return { rows, files };
}

/** The repo the dialog is about: the right-clicked tab's (props { tab, space }), else where the
 *  focused terminal is, else the shown tab's or space's folder. */
// The session to review: the focused pane, or the right-clicked tab's, but an agent in that tab
// if the pane isn't one. Its folder is its program's (`foreground.cwd`) where that differs from
// its shell's; `terminal` and `session` (a `--resume <id>`) find what it worked on.
function location(p) {
  const f = focused();
  const space = spaces().find((s) => (p?.space ? s.id === p.space : s.active));
  const tab = p?.tab ?? f?.tab;
  const all = panes().filter((x) => x.tab === tab);
  const pane = !p?.tab && f?.pane ? all.find((x) => x.pane === f.pane) : null;
  const agent = pane?.status ? pane : all.find((x) => x.status && x.terminal);
  const term = agent ? terminals().find((x) => x.address === agent.terminal) : null;
  const own = term?.foreground?.cwd || agent?.cwd || pane?.cwd || (!p?.tab && f?.cwd);
  const argv = term?.foreground?.argv ?? [];
  const resumed = argv.indexOf("--resume");
  return {
    cwd: own || all.find((x) => x.cwd)?.cwd || space?.folder || null, on: space?.machine ?? null, space: space?.id,
    terminal: agent?.terminal ?? null, session: resumed >= 0 ? argv[resumed + 1] ?? null : null,
  };
}

/** The session's branches, last changed first, the `folder` it works in now and `current`, that
 *  folder's branch (see `task branches` in agents-config). Empty where there's no such session or no `task`. */
async function sessionBranches(where) {
  if (!where.terminal && !where.session) return { branches: [], current: "" };
  const args = ["branches", ...(where.terminal ? ["--terminal", where.terminal] : []), ...(where.session ? ["--session", where.session] : [])];
  const r = await exec("task", args, { on: where.on, timeout: 20000 }).catch(() => null);
  try { return r?.code === 0 ? JSON.parse(r.stdout) : { branches: [], current: "" }; } catch { return { branches: [], current: "" }; }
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
/** What the dialog offers for `where` (see location): { branch, folder, head, note }, the
 *  session's branches that still exist, last changed first, the one it's on now on top. Each
 *  opens in the checkout it's in, if any, else in the session's. Without any: the branch of the
 *  session's folder (`head`: the commit, on a detached HEAD). */
async function branchChoices(where) {
  const root = (await git(["rev-parse", "--show-toplevel"], where)).trim(), at = { cwd: root, on: where.on };
  const [session, heads, worktrees] = await Promise.all([
    sessionBranches(where),
    git(["for-each-ref", "--format=%(refname:short)", "refs/heads"], at),
    git(["worktree", "list", "--porcelain"], at),
  ]);
  const exists = new Set(heads.split("\n").filter(Boolean));
  const checkouts = new Map();
  let path = null;
  for (const line of worktrees.split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice(9);
    else if (line.startsWith("branch refs/heads/")) checkouts.set(line.slice(18), path);
  }
  const choice = (branch) => ({ branch, folder: checkouts.get(branch) ?? root, head: branch, note: checkouts.has(branch) ? "checked out" : "not checked out" });
  const listed = session.branches.filter((b) => exists.has(b));
  if (!listed.length) {
    if (session.current && exists.has(session.current)) return [choice(session.current)];
    const current = (await git(["branch", "--show-current"], at)).trim();
    return [{ branch: current, folder: root, head: current || short((await git(["rev-parse", "HEAD"], at)).trim()) }];
  }
  const ordered = listed.includes(session.current) ? [session.current, ...listed.filter((b) => b !== session.current)] : listed;
  return ordered.map(choice);
}

/** A session's place for people: "Development / 2". */
const tabLabel = (a) => `${a.space_name} / ${a.tab_name || a.tab_index}`;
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

  // ---- The dialog: finds the repo, opens its review tab, and closes ----

  initDialog(cx) {
    this.error = null;
    this.handle.focus();
    const p = props();
    if (p.choices) { this.choices = p.choices; this.at = 0; this.place = { on: p.on ?? null, space: p.space }; return; }
    const where = location(p);
    if (checking()) return;
    if (!where.cwd) { this.error = "No folder: focus a terminal in the repo to review."; return; }
    cx.spawn(async (cx) => {
      try {
        const choices = await branchChoices(where);
        if (choices.length === 1) return this.open(choices[0], where);
        // A dialog as tall as its list, in place of this one.
        closeOverlay(p.overlay);
        openOverlay({ mod: MOD, kind: "dialog", width: 380, height: Math.min(76 + 30 * choices.length, 400), props: { choices, on: where.on, space: where.space } });
      } catch (e) {
        this.error = String(e.message ?? e); cx.notify();
      }
    });
  }

  /** Opens the review tab of `choice` ({ branch, folder, head }) and closes the dialog. */
  open(choice, place) {
    closeOverlay(props().overlay);
    run("tab.new", {
      name: tabTitle(repoName(choice.folder), choice.branch || choice.head),
      ...(place.space ? { space: place.space } : {}),
      mod: MOD,
      props: { folder: choice.folder, on: place.on, branch: choice.branch },
    });
  }

  renderDialog(t) {
    const close = () => closeOverlay(props().overlay);
    const root = v_flex().id("review-dialog").track_focus(this.handle)
      .size_full().p(18).gap(6).bg(t.popover).text_color(t.foreground).text_size(12.5)
      .child(div().text_size(15).font_semibold().child("Review changes"));
    if (!this.choices) {
      return root.justify_center()
        .on_key_down((e, cx) => { if (e.key === "escape") { close(); cx.stop_propagation(); } })
        .child(div().text_color(this.error ? t.ansi1 : t.muted).child(this.error ?? "Opening the review…"));
    }
    const n = this.choices.length;
    return root
      .on_key_down((e, cx) => {
        if (e.key === "escape") close();
        else if (e.key === "down") this.at = (this.at + 1) % n;
        else if (e.key === "up") this.at = (this.at + n - 1) % n;
        else if (e.key === "enter") this.open(this.choices[this.at], this.place);
        else return;
        cx.stop_propagation(); cx.notify();
      })
      .child(div().text_color(t.muted).mb(2).child("The branches this session changed:"))
      .children(this.choices.map((c, i) => h_flex().id(`choice-${i}`).h(26).px(8).gap(8).items_center().rounded(5).cursor_pointer()
        .when(i === this.at, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .on_click(() => this.open(c, this.place))
        .child(div().flex_1().min_w(0).truncate().font_family(mono()).child(c.branch))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(c.note ?? ""))));
  }

  // ---- The tab: commits, files, the diff and its comment threads ----
  // The diff is a list of nested views (parts.js): chunks of up to CHUNK lines, a thread under the
  // line it's about, the comment box under the selected lines. Data changes mark the tab dirty; a
  // short timer then rebuilds the list (only the tab may create its parts) and redraws.

  initTab(p, cx) {
    this.where = { cwd: p?.folder, on: p?.on ?? null };
    this.branch = p?.branch;
    // The commits to choose from (newest first), and the chosen ones: from `oldest` up to `newest`
    // (null: the latest, so new commits join the review). `anchor`: where a Shift+click extends from.
    this.commits = []; this.scope = null; this.pick = null; this.anchor = null; this.files = []; this.base = []; this.longest = 0; this.gutterChars = 3;
    this.comments = []; this.placed = new Map(); this.threads = new Map(); this.diffWidth = 900; this.unfolded = new Set();
    this.parts = []; this.partByKey = new Map(); this.entities = new Map(); this.heights = new Map(); this.seq = 0; this.diffSeq = 0;
    // The chunks near the view (see cull), and where a jump goes until the view is there.
    this.near = new Set(); this.pinned = null;
    // The dependencies the shown commits change (deps.js), and the diff row a click there went to.
    this.deps = null; this.depsError = null; this.depsOpen = false; this.depsShared = false; this.depsPick = null; this.depsView = "tree"; this.treeOpen = new Map(); this.marked = null;
    this.sel = null; this.busy = false; this.queued = []; this.search = { open: false, query: "", matches: [], at: -1, byRow: new Map(), length: 0 };
    this.key = `review-${Math.random().toString(36).slice(2)}`;
    this.colorer = new Colorer();
    OWNERS.set(this.key, this);
    this.scroll = ScrollHandle.new();
    this.searchInput = InputState.new({ placeholder: "Find in the diff" });
    this.searchInput.on("change", () => { this.searchTyped = Date.now(); });
    this.searchInput.on("submit", (_e, cx) => this.step(1, cx));
    trackTyping(this.searchInput);
    // Editing a commit's title in the list: Enter saves, Esc cancels.
    this.titleInput = InputState.new({ placeholder: "Commit title" });
    this.titleInput.on("submit", () => this.saveTitle());
    trackTyping(this.titleInput);
    if (checking() || !this.where.cwd) return;
    this.bench = p?.bench === "typing";
    if (this.bench) benchTyping(this, perfLog, cx);
    this.reload(cx);
    cx.spawn(async () => {
      const name = (await git(["config", "user.name"], this.where).catch(() => "")).trim();
      this.me = name.split(/\s+/)[0] || "Reviewer";
    });
    this.targets = {};
    readTextFile(TARGETS()).then((t) => { this.targets = JSON.parse(t) ?? {}; }).catch(() => {});
    this.rounds = {};
    readTextFile(ROUNDS()).then((t) => { this.rounds = JSON.parse(t) ?? {}; this.invalidate(); }).catch(() => {});
    this.seen = null;
    this.seenLoaded = readTextFile(SEEN()).then((t) => { this.seen = JSON.parse(t) ?? {}; }).catch(() => {}).finally(() => { this.seen ??= {}; });
    cx.timer.every(3000, (cx) => { this.sendWhenIdle(cx); this.watchClaude(); this.poll(cx); });
    let ticks = 0;
    cx.timer.every(50, (cx) => {
      // Work a part asked for (see later): started here, so it belongs to the tab, not the part.
      for (const work of this.queued.splice(0)) cx.spawn(work);
      this.cull();
      if (this.searchTyped && Date.now() - this.searchTyped > 150) { this.searchTyped = 0; this.find(this.searchInput.value(), cx); }
      // Syntax colors come in over the next ticks, a few ms each, so a big diff shows at once.
      const colored = this.colorer.step(8);
      if (colored.length) this.invalidate({ files: colored });
      if (this.dirty) { this.rebuild(cx); cx.notify(); return; }
      // The sticky file name follows the scroll position; redraw only when the file at the top changes.
      if (++ticks % 3 || window()?.visible === false || !this.parts.length) return;
      // A file picked in the list stays marked, though near the end it can't scroll to the top,
      // until the view scrolls away from where the jump left it.
      const c = this.chosen, y = this.scroll.offset().y;
      if (c && c.offset === null && Date.now() - c.at > 200) c.offset = y;
      else if (c && c.offset !== null && Math.abs(y - c.offset) > 2) { this.chosen = null; cx.notify(); }
      const top = this.topFile();
      if (top?.file !== this.stuck?.file || top?.sticky !== this.stuck?.sticky) cx.notify();
    });
  }

  async close() {
    for (const e of this.entities.values()) e.release();
    this.scroll?.release(); this.searchInput?.release(); this.titleInput?.release();
    OWNERS.delete(this.key);
  }

  /** Marks what needs drawing again; the 50 ms timer rebuilds, or `now(cx)` at once.
   *  `files`: paths whose chunks redraw; `rows`: diff rows whose chunks redraw; `ids`: threads. */
  invalidate({ all = false, files = [], threads = false, rows = [], ids = [] } = {}) {
    this.dirty = true;
    this.redraw ??= { all: false, files: new Set(), threads: false, rows: new Set(), ids: new Set() };
    this.redraw.all ||= all; this.redraw.threads ||= threads;
    for (const f of files) if (f) this.redraw.files.add(f);
    for (const r of rows) if (r !== undefined && r >= 0) this.redraw.rows.add(r);
    for (const i of ids) if (i !== undefined && i !== null) this.redraw.ids.add(i);
  }

  /** Rebuilds and redraws now, for what follows a click or a key. */
  // Only with the tab's own cx (its handlers and timers): from a part's handler the new parts would
  // belong to that part and the tab wouldn't redraw, leaving it on parts already released.
  now(cx) { if (this.dirty) this.rebuild(cx); cx.notify(); }

  /** A line under the header: an error (red) unless `info`. */
  say(text, info = false) { this.note = text; this.noteInfo = info; this.invalidate(); }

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
        await this.loadCommits();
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

  /** The commits to choose from: the branch's own since dev, or on dev itself its latest. Keeps
   *  the chosen range while its commits are still there, else chooses the default one. */
  async loadCommits() {
    // Each commit ends with \x1e: its message body may hold newlines.
    const format = ["--first-parent", `--format=%H${SEP}%P${SEP}%s${SEP}%an${SEP}%ar${SEP}%b\x1e`];
    let scope = null;
    for (const b of BASES) {
      const since = (await git(["merge-base", "HEAD", b], this.where).catch(() => "")).trim();
      if (!since) continue;
      // On dev itself, or a branch with no commits of its own: dev's latest commits instead.
      const base = b.replace("origin/", "");
      if (since !== this.head && this.current !== base) scope = { base, since, ref: b };
      break;
    }
    const log = await git(["log", ...format, ...(scope ? [`--max-count=${MAX_BRANCH}`, `${scope.since}..${this.head}`] : [`--max-count=${MAX_COMMITS}`, this.head])], this.where);
    this.commits = log.split("\x1e").map((l) => l.replace(/^\n+/, "")).filter(Boolean).map((l) => {
      const [sha, parents, subject, author, when, body] = l.split(SEP);
      return { sha, parent: parents.split(" ")[0] || EMPTY_TREE, subject, author, when, body: (body ?? "").trim() };
    });
    // Commits on no remote yet: their message can still be changed.
    const local = await git(["rev-list", `--max-count=${MAX_BRANCH}`, "HEAD", "--not", "--remotes"], this.where).catch(() => "");
    this.unpushed = new Set(local.split("\n").filter(Boolean));
    this.scope = scope;
    const has = (sha) => this.commits.some((c) => c.sha === sha);
    if (this.pick && has(this.pick.oldest) && (!this.pick.newest || has(this.pick.newest))) return;
    this.pick = await this.defaultPick();
    this.anchor = null;
  }

  /** The whole branch; on dev, the commits not pushed yet, else the latest one. */
  async defaultPick() {
    const last = this.commits.length - 1;
    if (last < 0) return null;
    if (this.scope) return { newest: null, oldest: this.commits[last].sha };
    const ahead = +(await git(["rev-list", "--first-parent", "--count", "@{upstream}..HEAD"], this.where).catch(() => "0")).trim() || 0;
    return { newest: null, oldest: this.commits[Math.min(Math.max(ahead, 1), this.commits.length) - 1].sha };
  }

  /** How many commits came after the comments were last sent from here (0: none, or not sent). */
  sinceSent() {
    const sha = this.rounds[this.targetKey()];
    return sha ? Math.max(0, this.commits.findIndex((c) => c.sha === sha)) : 0;
  }

  /** Starts editing commit c's title in the list. */
  editTitle(c, cx) {
    this.retitling = c.sha;
    this.titleInput.set_value(c.subject);
    cx.notify();
    cx.timer.after(40, () => this.titleInput.focus());
  }

  stopTitle() { this.retitling = null; this.titleInput.blur(); this.handle.focus(); this.invalidate(); }

  /** Gives the commit being edited the new title, keeping the rest of its message: the latest by
   *  amending only its message, an older one by a rebase that rewords it (the first commit of its
   *  to-do list), stashing uncommitted changes meanwhile. Commit hooks run as usual. */
  async saveTitle() {
    const c = this.commits.find((x) => x.sha === this.retitling), title = this.titleInput.value().trim();
    if (!c || this.busy) return;
    if (!title || title === c.subject) return this.stopTitle();
    const file = `${home()}/.config/herdr-app/data/review-message.txt`;
    await fs.writeFile(file, c.body ? `${title}\n\n${c.body}\n` : `${title}\n`);
    const command = c.sha === this.head
      ? `git commit --amend --only --cleanup=whitespace -F '${file}'`
      : `GIT_SEQUENCE_EDITOR="sed -i '1s/^pick/reword/'" GIT_EDITOR="cp '${file}'" git -c commit.cleanup=whitespace rebase -i --autostash ${c.sha}^`;
    this.busy = true; this.stopTitle();
    const r = await exec("sh", ["-c", command], { cwd: this.where.cwd, on: this.where.on, timeout: 60000 }).catch((e) => ({ code: 1, stderr: String(e.message ?? e) }));
    if (r.code !== 0) {
      if (c.sha !== this.head) await exec("git", ["rebase", "--abort"], { cwd: this.where.cwd, on: this.where.on }).catch(() => {});
      this.say(`Couldn't change the title: ${(r.stderr || r.stdout || "").trim().split("\n").pop()}`);
    }
    this.busy = false;
    await this.reload();
  }

  /** The whole message of an unpushed commit in Neovim, in a new tab (see saveTitle for how). */
  reword(c) {
    this.retitling = null; this.titleInput.blur();
    const script = c.sha === this.head ? "git commit --amend --only"
      : `GIT_SEQUENCE_EDITOR="sed -i '1s/^pick/reword/'" git rebase -i --autostash ${c.sha}^`;
    run("terminal.open", { argv: ["sh", "-c", `GIT_EDITOR=nvim ${script}`], folder: this.where.cwd, place: "tab" });
  }

  /** The chosen commits' indexes in this.commits: [newest, oldest], or null. */
  pickedRange() {
    if (!this.pick) return null;
    const lo = this.pick.newest ? this.commits.findIndex((c) => c.sha === this.pick.newest) : 0;
    const hi = this.commits.findIndex((c) => c.sha === this.pick.oldest);
    return lo < 0 || hi < 0 ? null : [Math.min(lo, hi), Math.max(lo, hi)];
  }

  /** A click on commit i picks it alone; with Shift, the range from the last clicked one to it. */
  pickCommit(i, shift, cx) {
    const range = this.pickedRange();
    const from = shift ? this.commits.findIndex((c) => c.sha === this.anchor) : -1;
    const j = from >= 0 ? from : shift && range ? (i < range[0] ? range[1] : range[0]) : i;
    const lo = Math.min(i, j), hi = Math.max(i, j);
    if (!shift) this.anchor = this.commits[i].sha;
    this.setPick({ newest: lo === 0 ? null : this.commits[lo].sha, oldest: this.commits[hi].sha }, cx);
  }

  setPick(pick, cx) {
    if (pick && this.pick && pick.newest === this.pick.newest && pick.oldest === this.pick.oldest) return;
    this.pick = pick; this.loading = true; this.invalidate();
    // A commit link in a thread calls this, and the new diff may drop that thread.
    this.later(async () => {
      try { await this.loadDiff(); await this.placeComments(); this.error = null; }
      catch (e) { this.error = String(e.message ?? e); }
      finally { this.loading = false; this.invalidate(); }
    });
  }

  /** The commits the diff of the chosen range compares. From the branch's start, that's where its
   *  newest one last had dev merged in (else where it left dev), as in GitLab: from the first
   *  commit's parent, what dev merges brought in would count as the branch's own. A range that
   *  starts later still shows that, and `devMerged` says so. */
  async sides([lo, hi]) {
    const b = this.commits[lo].sha, parent = this.commits[hi].parent;
    this.devMerged = false;
    if (!this.scope) return [parent, b];
    const since = async (sha) => (await git(["merge-base", sha, this.scope.ref], this.where).catch(() => "")).trim();
    const base = await since(b);
    if (base && hi === this.commits.length - 1) return [base, b];
    this.devMerged = Boolean(base) && base !== await since(parent);
    return [parent, b];
  }

  async loadDiff() {
    const range = this.pickedRange();
    const [a, b] = range ? await this.sides(range) : [this.head, this.head];
    const text = await git(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", a, b], this.where);
    const { rows, files } = diffRows(text);
    this.view = { a, b };
    this.limited = rows.length > MAX_ROWS;
    this.base = rows.slice(0, MAX_ROWS);
    this.files = files.filter((f) => f.row < MAX_ROWS);
    let longest = 0, number = 0;
    for (const r of this.base) {
      if (r.text && r.kind !== "@" && r.text.length > longest) longest = Math.min(r.text.length, 400);
      if (r.kind !== "@") number = Math.max(number, r.old ?? 0, r.new ?? 0);
    }
    this.longest = longest;
    this.gutterChars = Math.max(3, String(number).length);
    this.sel = null; this.fileTexts = new Map(); this.unfolded = new Set(); this.diffSeq++;
    this.colorer.start(this.base, this.files);
    this.search.matches = []; this.search.byRow = new Map(); this.search.at = -1; this.focus = null;
    if (this.search.query) this.find(this.search.query);
    this.invalidate({ all: true });
    this.pin(0);
    this.scroll.scroll_to_item(0);
    this.loadDeps();
  }

  /** Reads the dependencies of the commits shown, without holding up the diff. */
  loadDeps() {
    const view = this.view, files = this.files;
    this.deps = null; this.depsError = null; this.depsPick = null; this.treeOpen = new Map(); this.marked = null;
    this.later(async () => {
      let deps = null, error = null;
      try { deps = await loadDeps(view, files, this.where); } catch (e) { error = String(e.message ?? e); }
      // Other commits were picked meanwhile.
      if (this.view !== view) return;
      this.deps = deps; this.depsError = error;
      this.invalidate();
    });
  }

  /** Goes to the line of a use ({ path, line }) of another package and marks it; one this diff
   *  doesn't show (code that was there before) opens in Neovim. */
  goToUse(use, side, cx) {
    const row = this.anchorRow(use.path, side, use.line);
    if (row < 0) return this.openInEditor(use.path, use.line, side === "old" ? this.view.a : this.view.b);
    const before = this.base.indexOf(this.marked);
    this.marked = this.base[row];
    this.unfolded.add(use.path);
    this.invalidate({ rows: [before, row] });
    this.jumpToRow(row, cx);
  }

  /** Goes to a file of the diff. */
  goToFile(path, cx) {
    const f = this.files.find((x) => x.path === path);
    if (!f) return;
    this.chosen = { file: f, offset: null, at: Date.now() };
    this.jumpTo(this.parts.findIndex((p) => p.file === f), cx); cx.notify();
  }

  async loadComments() {
    if (!this.current) { this.comments = []; this.placed = new Map(); this.threads = new Map(); this.invalidate({ threads: true }); return; }
    const { file, entries } = await listComments(this.where);
    this.commentsFile = file;
    this.commentsRaw = (await readTextFile(file, { on: this.where.on }).catch(() => null)) ?? "";
    this.comments = entries;
    await this.seenLoaded;
    // First seen: everything so far counts as read. Replies by me are read too.
    let changed = false;
    for (const c of entries) {
      const key = `${file}|${c.id}`, seen = this.seen[key];
      const mine = seen !== undefined && c.replies.slice(seen).every((r) => r.by === this.me);
      if (seen === undefined || mine && seen !== c.replies.length) { this.seen[key] = c.replies.length; changed = true; }
    }
    if (changed) this.saveSeen();
    await this.placeComments();
  }

  /** How many of the comment's replies are new to me. */
  unread(c) {
    const seen = this.seen?.[`${this.commentsFile}|${c.id}`];
    return seen === undefined ? 0 : Math.max(0, c.replies.length - seen);
  }

  markSeen(id) {
    const c = this.threads.get(id);
    if (!c || !this.unread(c)) return;
    this.seen[`${this.commentsFile}|${id}`] = c.replies.length;
    this.saveSeen();
    this.invalidate({ ids: [id] });
  }

  saveSeen() { fs.writeFile(SEEN(), JSON.stringify(this.seen)).catch(() => {}); }

  /** The next thread with new replies after the current one; jumps there and marks it read. */
  nextUnread(cx) {
    const list = this.parts.map((p, i) => ({ p, i })).filter(({ p }) => p.kind === "thread" && this.unread(this.threads.get(p.id)));
    if (!list.length) return;
    const at = list.findIndex(({ p }) => p.id === this.currentThread);
    const next = list[(at + 1) % list.length];
    this.goToThread(next.p.id, next.i, cx);
  }

  /** Jumps to thread `id` (part `index`), marks it current and read. */
  goToThread(id, index, cx) {
    this.invalidate({ ids: [this.currentThread, id] });
    this.currentThread = id;
    this.markSeen(id);
    const focus = this.threads.get(id)?.focus;
    if (focus >= 0) this.lastJump = { id, index: this.jumpToRow(focus, cx) };
    else { this.now(cx); this.jumpTo(index, cx); this.lastJump = { id, index }; }
  }

  /** The row (an index into this.base) showing `line` of `path` on that side, or -1. */
  anchorRow(path, side, line) {
    const file = this.files.find((f) => f.path === path);
    if (!file) return -1;
    for (let i = file.row + 1; i < this.base.length && this.base[i].kind !== "file"; i++) {
      const r = this.base[i];
      if (!"+- ".includes(r.kind || "x")) continue;
      if (side === "new" ? r.new === line && r.kind !== "-" : r.old === line && r.kind !== "+") return i;
    }
    return -1;
  }

  /** Puts each comment of a file in this view under the line it's about: by its commit when this
   *  view shows that commit's side, else by finding its quoted code in the newer side. */
  async placeComments() {
    const placed = new Map(), threads = new Map(), { a, b } = this.view ?? {};
    for (const c of this.comments) {
      // On the branch as a whole: at the top of the diff (placed under -1).
      if (!c.path) { placed.set(-1, [...(placed.get(-1) ?? []), c.id]); threads.set(c.id, { ...c, note: null, row: -1, focus: -1 }); continue; }
      const file = this.files.find((f) => f.path === c.path);
      if (!file) continue;
      // On the whole file: right under its name.
      if (c.first === null) { placed.set(file.row, [...(placed.get(file.row) ?? []), c.id]); threads.set(c.id, { ...c, note: null, row: file.row, focus: file.row }); continue; }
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
      // A jump to the thread shows the first line it's about.
      const first = row < 0 ? -1 : this.anchorRow(c.path, side, line - (c.last - c.first));
      threads.set(c.id, { ...c, note, row: at, focus: first >= 0 ? first : at });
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
    const s = this.sel, list = [];
    const composerAt = !s || s.dragging ? -2 : s.general ? -1 : s.whole ? this.files.find((f) => f.path === s.path)?.row ?? -2 : this.anchorRow(s.path, s.side, s.last);
    const threadsAt = (k, f) => (this.placed.get(k) ?? []).map((id) => ({ key: `t:${id}`, kind: "thread", file: f, id }));
    // Comments on the branch as a whole come first, then the files.
    list.push(...threadsAt(-1, null));
    if (composerAt === -1) list.push({ key: "composer", kind: "composer", file: null });
    this.files.forEach((f, i) => {
      const end = this.files[i + 1]?.row ?? this.base.length;
      if (end - f.row > FOLD_ROWS && !this.unfolded.has(f.path)) {
        list.push({ key: `${this.diffSeq}:${f.row}:folded`, kind: "chunk", file: f, start: f.row, end: f.row + 1, folded: end - f.row - 1 });
        list.push(...threadsAt(f.row, f));
        if (composerAt === f.row) list.push({ key: "composer", kind: "composer", file: f });
        return;
      }
      // A cut LEAD rows above the jump target, so a jump can put that part at the top.
      const cut = this.focus > f.row && this.focus < end ? Math.max(f.row + 1, this.focus - LEAD) : -1;
      let start = f.row;
      for (let k = f.row; k < end; k++) {
        const after = threadsAt(k, f);
        if (k === composerAt) after.push({ key: "composer", kind: "composer", file: f });
        if (k + 1 - start >= CHUNK || after.length || k === end - 1 || k + 1 === cut) {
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
    const redraw = this.redraw ?? { all: false, files: new Set(), threads: false, rows: new Set(), ids: new Set() };
    const hitRows = (p) => { for (const r of redraw.rows) if (r >= p.start && r < p.end) return true; return false; };
    this.dirty = false; this.redraw = null;
    const parts = this.partList(), keep = new Set(parts.map((p) => p.key));
    for (const [key, entity] of this.entities) if (!keep.has(key)) { entity.release(); this.entities.delete(key); this.heights.delete(key); }
    for (const part of parts) {
      const props = { owner: this.key, key: part.key, id: part.id };
      const existing = this.entities.get(part.key);
      if (!existing) {
        this.entities.set(part.key, cx.new(part.kind === "chunk" ? Chunk : part.kind === "thread" ? Thread : Composer, props));
      } else if (redraw.all || part.kind === "composer" || redraw.files.has(part.file?.path)
        || (part.kind === "thread" && (redraw.threads || redraw.ids.has(part.id))) || (part.kind === "chunk" && hitRows(part))) {
        existing.set_props({ ...props, v: ++this.seq });
      }
      part.entity = this.entities.get(part.key);
    }
    this.parts = parts;
    this.partByKey = new Map(parts.map((p) => [p.key, p]));
    for (const key of this.near) if (!keep.has(key)) this.near.delete(key);
    this.cull();
  }

  /** Chunks far from the view draw as empty space of their height: the window lays out every
   *  element of the diff on each frame, which made typing slow in a big diff. A chunk coming near
   *  redraws; the tab's timer checks every tick, a screen ahead each way. */
  cull() {
    if (!this.m) return;
    const screen = this.scroll.viewport_size().height || 1200, ys = [this.scroll.offset().y];
    if (this.pinned && Date.now() < this.pinned.until) ys.push(this.pinned.y);
    let top = 0;
    for (const p of this.parts) {
      const h = this.partHeight(p), near = ys.some((y) => top + h > y - screen && top < y + 2 * screen);
      top += h;
      if (p.kind !== "chunk" || near === this.near.has(p.key)) continue;
      if (near) this.near.add(p.key); else this.near.delete(p.key);
      p.entity?.set_props({ owner: this.key, key: p.key, id: p.id, v: ++this.seq });
    }
  }

  /** Draws the chunks around `y` now, before a jump there: the scroll position moves only on the next frame. */
  pin(y) { this.pinned = { y, until: Date.now() + 500 }; this.cull(); }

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
    const top = this.partTop(index);
    this.pin(top);
    if (top > this.scroll.offset().y + 1) {
      // First to the part that ends a screen below the target, which leaves the target just above
      // the top edge (not to the very end, which flashes the end of the diff), then up to it.
      const screen = this.scroll.viewport_size().height || 600;
      let past = index, y = top;
      while (past < this.parts.length - 1 && y + this.partHeight(this.parts[past]) < top + screen + 1) y += this.partHeight(this.parts[past++]);
      this.scroll.scroll_to_item(past);
      cx.timer.after(20, (cx) => { this.scroll.scroll_to_item(index); cx.notify(); });
    } else {
      this.scroll.scroll_to_item(index);
    }
  }

  /** The part that shows base row `row`. */
  partOfRow(row) {
    return this.parts.findIndex((p) => p.kind === "chunk" && row >= p.start && row < p.end);
  }

  /** Scrolls diff row `row` near the top: LEAD rows above it, below the sticky file name. */
  jumpToRow(row, cx) {
    if (row === undefined || row < 0) return;
    this.focus = row;
    this.invalidate();
    this.rebuild(cx);
    const first = this.files.findLast((f) => f.row <= row)?.row ?? 0;
    const index = this.partOfRow(row - LEAD <= first ? first : row - LEAD);
    this.jumpTo(index, cx);
    cx.notify();
    return index;
  }

  /** Shows up to EXPAND hidden lines: above hunk row `row`, or after the file's last hunk (its "more" row). */
  async expand(row) {
    const r = this.base[row], f = r?.file;
    if (!f || (r.kind !== "@" && r.kind !== "more") || this.expanding) return;
    this.expanding = true;
    try {
      const key = f.path;
      if (!this.fileTexts.has(key)) this.fileTexts.set(key, await git(["show", `${this.view.b}:${key}`], this.where).catch(() => ""));
      const lines = this.fileTexts.get(key).replace(/\n$/, "").split("\n");
      // The last line number shown before this row, on each side.
      let prevNew = 0, prevOld = 0;
      for (let k = f.row + 1; k < row; k++) {
        const x = this.base[k];
        if (x.kind === " " || x.kind === "+") prevNew = x.new;
        if (x.kind === " " || x.kind === "-") prevOld = x.old;
      }
      const make = (from, to, delta) => lines.slice(from - 1, to).map((text, i) => ({ kind: " ", file: f, old: from + i + delta, new: from + i, text: untab(text) || " " }));
      let rows, replace;
      if (r.kind === "@") {
        const first = Math.max(prevNew + 1, r.new - EXPAND);
        rows = make(first, r.new - 1, r.old - r.new);
        replace = first <= prevNew + 1;  // the gap is closed: the hunk row goes
        if (!replace) { const delta = r.old - r.new; r.new = first; r.old = first + delta; }
      } else {
        rows = make(prevNew + 1, Math.min(lines.length, prevNew + EXPAND), prevOld - prevNew);
        replace = prevNew + EXPAND >= lines.length;  // nothing more below
      }
      if (r.kind === "@" && !replace) this.base.splice(row + 1, 0, ...rows);
      else if (r.kind === "@") this.base.splice(row, 1, ...rows);
      else this.base.splice(row, replace ? 1 : 0, ...rows);
      for (const file of this.files) file.row = this.base.findIndex((x) => x.kind === "file" && x.file === file);
      for (const x of rows) if (x.text.length > this.longest) this.longest = Math.min(x.text.length, 400);
      this.focus = null; this.diffSeq++;
      this.colorer.again(f);
      if (this.search.query) this.find(this.search.query);
      await this.placeComments();
      this.invalidate({ all: true });
    } catch (e) {
      this.say(String(e.message ?? e));
    } finally {
      this.expanding = false;
    }
  }

  unfold(path) { this.unfolded.add(path); this.invalidate({ files: [path] }); }

  // -- Moving through comments and search matches --

  /** The next (by 1) or previous (by -1) thread from the scroll position. */
  stepThread(by, cx) {
    const y = this.scroll.offset().y, list = [];
    let top = 0;
    this.parts.forEach((p, i) => { if (p.kind === "thread") list.push({ i, top, id: p.id }); top += this.partHeight(p); });
    if (!list.length) return;
    // Still where the last jump left it: step from that thread, though its lines sit above it.
    const j = this.lastJump, at = j && Math.abs(this.partTop(j.index) - y) < 4 ? list.findIndex((x) => x.id === j.id) : -1;
    const next = at >= 0 ? list[(at + by + list.length) % list.length]
      : by > 0 ? list.find((x) => x.top > y + 2) ?? list[0] : [...list].reverse().find((x) => x.top < y - 2) ?? list[list.length - 1];
    this.goToThread(next.id, next.i, cx);
  }

  /** Puts the next (by 1) or previous (by -1) file's name at the top. */
  /** To the start (gg) or the very end (G) of the diff. */
  jumpToEdge(end, cx) {
    if (!this.m || !this.parts.length) return;
    this.chosen = null;
    let total = 0;
    for (const p of this.parts) total += this.partHeight(p);
    this.pin(end ? Math.max(0, total - (this.scroll.viewport_size().height || 600)) : 0);
    // The empty marker after the last part: showing it shows the end.
    this.scroll.scroll_to_item(end ? this.parts.length : 0);
    cx.notify();
  }

  stepFile(by, cx) {
    if (!this.files.length) return;
    const at = this.files.indexOf(this.chosen?.file ?? this.stuck?.file ?? this.topFile()?.file);
    const next = this.files[Math.max(0, Math.min(this.files.length - 1, at < 0 ? 0 : at + by))];
    this.chosen = { file: next, offset: null, at: Date.now() };
    this.jumpTo(this.parts.findIndex((p) => p.file === next), cx);
    cx.notify();
  }

  /** Opens the file in Neovim, in a new tab, at the line under the pointer (else the line at the
   *  top of the view). Neovim opens the file as it is in the checkout now, so the line moves
   *  with the changes made since the commit shown (git diff <commit> against the working tree). */
  openInEditor(path, line, commit) {
    if (!path) {
      let row = this.hover ?? this.rowAtTop();
      // A file name, hunk or "more" row: the first line after it.
      while (row !== null && row < this.base.length && !"+- ".includes(this.base[row].kind || "x")) row++;
      const r = row === null ? null : this.base[row];
      if (!r?.file) return;
      path = r.file.path;
      [line, commit] = r.kind === "-" ? [r.old, this.view.a] : [r.new, this.view.b];
    }
    (async () => {
      const diff = await git(["diff", "-U0", "--no-ext-diff", "--no-color", commit, "--", path], this.where).catch(() => "");
      run("terminal.open", { argv: ["nvim", `+${movedLine(diff, line)}`, path], folder: this.where.cwd, place: "tab" });
    })();
  }

  /** The diff row at the top of the view. */
  rowAtTop() {
    const y = this.scroll.offset().y;
    let top = 0;
    for (const p of this.parts) {
      const h = this.partHeight(p);
      if (p.kind === "chunk" && top + h > y) return Math.min(p.end - 1, p.start + Math.max(0, Math.floor((y - top) / this.m.row)));
      top += h;
    }
    return null;
  }

  /** The keyboard shortcuts, under the header (the keyboard icon or ?). */
  keysPanel(t) {
    const KEYS = [["n / p", "Next / previous comment"], ["u", "Next comment with new replies"], ["] / [", "Next / previous file"], ["gg / G", "Start / end of the diff"],
      ["r", "Reply to the current comment"], ["e", "Edit the current comment"], ["d", "Show or hide where the changes are in the project"], ["o", "Open the line under the pointer in Neovim"],
      ["/ or Ctrl+F", "Find in the diff"], ["Ctrl+C", "Copy the selected text"], ["Ctrl+Enter", "Save a comment or reply"], ["Esc", "Cancel, close"], ["?", "Show or hide this list"]];
    return v_flex().absolute().top(44).right(14).w(420).p(10).gap(2).rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_lg().text_size(12)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(div().pb(4).text_size(11).font_semibold().text_color(t.muted).child("KEYBOARD (when no text box has the cursor)"))
      .children(KEYS.map(([k, what]) => h_flex().gap(10).items_center().min_h(22)
        .child(div().w(90).flex_none().font_family(mono()).text_color(t.accent).child(k))
        .child(div().flex_1().text_color(t.foreground).child(what))));
  }

  openSearch(cx) {
    this.search.open = true;
    this.invalidate();
    cx.notify();
    cx.timer.after(40, () => this.searchInput.focus());
  }

  closeSearch(cx) {
    const rows = this.search.matches.map((m) => m.row);
    this.search = { open: false, query: "", matches: [], at: -1, byRow: new Map(), length: 0 };
    this.searchInput.set_value(""); this.searchInput.blur(); this.handle.focus();
    this.invalidate({ rows });
    this.now(cx);
  }

  /** Finds every place the query is in the diff's lines (case ignored) and goes to the first. */
  find(query, cx) {
    const before = this.search.matches.map((m) => m.row), q = query.trim().toLowerCase();
    const matches = [], byRow = new Map();
    if (q) this.base.forEach((r, row) => {
      if (!r.text || r.kind === "@" || r.kind === "file") return;
      const text = r.text.toLowerCase();
      for (let at = text.indexOf(q); at >= 0; at = text.indexOf(q, at + q.length)) {
        matches.push({ row, at });
        byRow.set(row, [...(byRow.get(row) ?? []), matches.length - 1]);
      }
    });
    Object.assign(this.search, { query, matches, byRow, length: q.length, at: -1 });
    this.invalidate({ rows: [...before, ...byRow.keys()] });
    if (cx && matches.length) this.step(1, cx);
    else if (cx) this.now(cx);
  }

  step(by, cx) {
    const s = this.search, n = s.matches.length;
    if (!n) return;
    const was = s.matches[s.at]?.row;
    s.at = s.at < 0 ? 0 : (s.at + by + n) % n;
    const row = s.matches[s.at].row, path = this.base[row].file.path;
    this.unfolded.add(path);
    this.invalidate({ rows: [was, row] });
    this.jumpToRow(row, cx);
  }

  // -- Writing comments --

  /** A press on a line's numbers starts selecting lines (with shift: extends the selection).
   *  True when the press is on the lines of the open comment box, which stays as it is. */
  dragStart(row, extend) {
    const r = this.base[row];
    if (!r || !r.kind || !"+- ".includes(r.kind)) return;
    if (this.blocked()) return this.say(this.blocked());
    const side = r.kind === "-" ? "old" : "new", line = side === "old" ? r.old : r.new, path = r.file.path;
    const before = this.sel?.path, same = extend && this.sel && this.sel.path === path && this.sel.side === side;
    const anchor = same ? (line < this.sel.first ? this.sel.last : this.sel.first) : line;
    const first = Math.min(anchor, line), last = Math.max(anchor, line), s = this.sel;
    this.drag = { path, side, anchor };
    // A press on the lines whose box is open keeps the box and its draft, until a drag changes them.
    if (s && !s.dragging && !s.whole && !s.general && s.path === path && s.side === side && s.first === first && s.last === last) return true;
    this.sel = { path, side, first, last, dragging: true };
    this.note = null;
    this.invalidate({ files: [before, path] });
  }

  /** The pointer is over diff row `row` while selecting: select from the anchor to its line. */
  dragMove(row) {
    const d = this.drag, r = this.base[row];
    if (!d || r?.file?.path !== d.path) return;
    const line = d.side === "old" ? (r.kind !== "+" ? r.old : undefined) : (r.kind !== "-" ? r.new : undefined);
    if (line === undefined) return;
    const first = Math.min(d.anchor, line), last = Math.max(d.anchor, line);
    if (first === this.sel.first && last === this.sel.last) return;
    this.sel = { ...this.sel, first, last, dragging: true };
    this.invalidate({ files: [d.path] });
  }

  /** The button is released: open the comment box under the selected lines. */
  dragEnd() {
    if (!this.drag) return;
    this.drag = null;
    if (!this.sel?.dragging) return;
    this.sel = { ...this.sel, dragging: false };
    this.invalidate({ files: [this.sel.path] });
  }

  /** Opens the comment box for the whole file `path`, or (null) the branch as a whole. */
  commentOn(path) {
    if (this.blocked()) return this.say(this.blocked());
    const before = this.sel?.path;
    this.sel = path ? { path, whole: true } : { general: true };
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
    // cx is often a comment box's, which closes once the comment is saved.
    this.later(async () => {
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

  /** Async work asked for from a part's handler: the tab's timer starts it within 50 ms, so it
   *  belongs to the tab and goes on when the part (a comment box that closes) is released. */
  later(work) { this.queued.push(work); }

  save(text, cx, done) {
    const sel = this.sel;
    if (!sel) return;
    const commit = sel.side === "old" ? this.view.a : this.view.b;
    const lines = sel.general || sel.whole ? "-" : sel.first === sel.last ? String(sel.first) : `${sel.first}-${sel.last}`;
    const where = sel.general ? ["-", "-"] : [sel.path, lines, "--commit", commit];
    this.act(["add", ...where, text], cx, () => { done(); this.cancel(); });
  }

  // -- Sending the comments to Claude --
  // Only a Claude session working in this checkout can answer: /review-comments reads the comments
  // of the branch checked out where it runs. One such session gets them at once; with several,
  // a list to pick from (the last one picked first); with none, an offer to start one here.

  /** The Claude sessions working in this checkout (not in a worktree inside it): where their commands
   *  run, by `task branches` (a `cd` into a worktree moves them, not their program), else where
   *  their program runs. */
  async sessions() {
    const root = this.where.cwd.replace(/\/+$/, "");
    const claudes = agents().filter((a) => a.app === "claude-code" || a.program?.key === "claude");
    const found = (await Promise.all(claudes.map(async (a) => {
      const r = await exec(`${home()}/.local/bin/hc`, ["get", a.address], { timeout: 5000 }).catch(() => null);
      let d;
      try { d = JSON.parse(r?.stdout ?? ""); } catch { return null; }
      const argv = d.foreground?.argv ?? [], resumed = argv.indexOf("--resume");
      const { folder } = await sessionBranches({ terminal: a.address, session: resumed >= 0 ? argv[resumed + 1] : null, on: this.where.on });
      const cwd = folder || d.foreground?.cwd || d.cwd;
      const inside = cwd === root || cwd?.startsWith(root + "/");
      return inside && !cwd.startsWith(root + "/.claude/worktrees/") ? a : null;
    }))).filter(Boolean);
    const last = this.targets[this.targetKey()];
    return found.sort((a, b) => (b.address === last) - (a.address === last));
  }

  targetKey() { return `${this.where.cwd}|${this.branch}`; }

  /** The Send to Claude button. */
  sendClicked(cx) {
    if (this.waiting) { this.waiting = null; this.say("Not sent.", true); return this.now(cx); }
    if (this.picker) { this.picker = null; return cx.notify(); }
    if (this.blocked()) return this.say(this.blocked());
    cx.spawn(async (cx) => {
      const found = await this.sessions();
      if (found.length === 1) this.deliver(found[0], cx);
      else { this.picker = found; this.invalidate(); }
    });
  }

  /** Sends /review-comments to the session, or waits until it's done with what it's doing. */
  deliver(a, cx) {
    this.picker = null;
    this.targets[this.targetKey()] = a.address;
    fs.writeFile(TARGETS(), JSON.stringify(this.targets, null, 1)).catch(() => {});
    const now = agents().find((x) => x.address === a.address);
    if (!now) return this.say("That Claude session has ended.");
    if (BUSY.has(now.status)) { this.waiting = a.address; this.say(`Claude in ${tabLabel(now)} is busy: the comments go out once it's done.`, true); return; }
    this.waiting = null;
    this.say(`Sending the comments to Claude in ${tabLabel(now)}…`, true);
    cx.spawn(async () => {
      // hc send pastes and presses Enter; it waits while someone is typing there.
      const r = await exec(`${home()}/.local/bin/hc`, ["send", a.address, COMMAND], { timeout: 30000 }).catch((e) => ({ code: 1, stderr: String(e.message ?? e) }));
      if (r.code !== 0) return this.say(`Couldn't send: ${(r.stderr || r.stdout || "").trim()}`);
      this.sent = { address: a.address, at: Date.now(), busy: false };
      this.rounds[this.targetKey()] = this.head;
      fs.writeFile(ROUNDS(), JSON.stringify(this.rounds, null, 1)).catch(() => {});
      this.say(null); this.invalidate({ threads: true });
    });
  }

  /** Claude is working through the comments sent from here: edits would come too late. */
  claudeWorking() { return Boolean(this.sent); }

  /** Every 3 s: is Claude still on the comments sent? Done once it went busy and then not, or
   *  (it may finish between two looks) 20 s after sending without ever looking busy. */
  watchClaude() {
    const s = this.sent;
    if (!s) return;
    const a = agents().find((x) => x.address === s.address), busy = a && BUSY.has(a.status);
    if (busy) { s.busy = true; return; }
    if (a && !s.busy && Date.now() - s.at < 20000) return;
    this.sent = null;
    const fresh = this.comments.reduce((n, c) => n + this.unread(c), 0), made = this.sinceSent();
    const news = [fresh && plural(fresh, "new reply", "new replies"), made && `${plural(made, "new commit")} (see New since sent)`].filter(Boolean).join(", ");
    this.say(a ? `Claude is done${news ? `: ${news}` : ""}.` : "That Claude session has ended.", true);
    this.invalidate({ threads: true });
  }

  /** Every 3 s: a session that was busy gets the comments once it's idle. */
  sendWhenIdle(cx) {
    if (!this.waiting) return;
    const a = agents().find((x) => x.address === this.waiting);
    if (!a) { this.waiting = null; return this.say("That Claude session has ended: nothing sent."); }
    if (!BUSY.has(a.status)) this.deliver(a, cx);
  }

  /** Starts Claude in this checkout, working through the comments from the start. */
  startClaude() {
    this.picker = null;
    run("terminal.open", { argv: [`${home()}/.local/bin/claude-neocargo`, COMMAND], folder: this.where.cwd, place: "tab" });
    this.say("Started Claude in a new tab: it works through the comments right away.", true);
  }

  sendPicker(t) {
    const row = (id, on_click, ...children) => h_flex().id(id).min_h(40).px(10).py(4).gap(10).items_center().rounded(6).cursor_pointer()
      .hover((st) => st.bg(t.hover)).on_click(on_click).children(children);
    const list = this.picker ?? [], last = this.targets[this.targetKey()];
    return v_flex().absolute().top(44).right(14).w(400).p(6).gap(2).rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_lg()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(div().px(10).pt(4).pb(6).text_size(11).text_color(t.muted).child(list.length
        ? `${plural(list.length, "Claude session")} in this checkout. Send the open comments to:`
        : "No Claude session works in this checkout."))
      .children(list.map((a) => row(`to-${a.address}`, (_e, cx) => this.deliver(a, cx),
        div().w(8).h(8).flex_none().rounded(4).bg(t[a.status] ?? t.muted),
        v_flex().flex_1().min_w(0)
          .child(div().truncate().font_semibold().child(a.title || "Claude"))
          .child(div().truncate().text_size(11).text_color(t.muted).child(`${tabLabel(a)} · ${a.status}${a.address === last ? " · last used" : ""}`)))))
      .child(row("start", () => this.startClaude(),
        div().flex_1().child(`Start a new Claude session in ${repoName(this.where.cwd)}`),
        div().text_size(11).text_color(t.muted).child("new tab")));
  }

  // -- Drawing --

  fileHeader(f, t, m, sticky) {
    const parts = f.path.split("/"), name = parts.pop();
    const open = this.comments.filter((c) => c.path === f.path && c.status === "open").length;
    return h_flex().w_full().h(m.row).flex_none().px(10).gap(8).items_center().bg(t.raised).border_t(1).border_color(t.border).font_family(mono())
      .when(sticky, (e) => e.border_b(1).shadow_md())
      .text_size(12)
      .child(div().px(5).rounded(4).bg(fileColor(t, f.status) + "33").text_color(fileColor(t, f.status)).font_semibold().child(f.status))
      .child(TextView.markdown(`path-${sticky ? "stuck" : f.row}`, `${plainMd(parts.length ? parts.join("/") + "/" : "")}**${plainMd(name)}**`).selectable(true)
        .on_selection_change((sel) => { this.copied = sel?.text ?? null; }))
      .child(div().text_color(t.ansi2).child(`+${f.add}`)).child(div().text_color(t.ansi1).child(`−${f.del}`))
      .when(open > 0, (e) => e.child(badge(plural(open, "open comment"), t.ansi3)))
      .child(div().flex_1())
      .child(this.smallIcon(`comment-${sticky ? "stuck" : f.row}`, "comment-plus", t, "Comment on the whole file", (_e, cx) => { cx.stop_propagation(); this.commentOn(f.path); }))
      .when(f.status !== "D", (e) => e.child(this.smallIcon(`nvim-${sticky ? "stuck" : f.row}`, "file-pen", t, "Open in Neovim (o)", (_e, cx) => {
        cx.stop_propagation();
        this.openInEditor(f.path, this.base.find((r) => r.file === f && (r.kind === "+" || r.kind === " "))?.new ?? 1, this.view.b);
      })));
  }

  smallIcon(id, name, t, tip, on_click) {
    return div().id(id).w(22).h(22).flex().flex_none().items_center().justify_center().rounded(5).cursor_pointer()
      .hover((st) => st.bg(t.hover)).tooltip(tip).on_click(on_click)
      .child(svg(`mods/review/${name}.svg`).size(14).text_color(t.muted));
  }

  /** The backdrop of diff rows [start, end), drawn by a Chunk (no handlers: the chunk takes the
   *  presses). The code itself is in the chunk's selectable text, laid over the rows. Each run of
   *  like rows is one block with its numbers as one text: the window lays out every row of the
   *  diff on each frame, so elements per row made typing slow. */
  lineRows(start, end, t, m) {
    const s = this.sel, blocks = [];
    const special = (r) => r.kind === "file" || r.kind === "@" || r.kind === "more";
    const selected = (r) => {
      const side = r.kind === "-" ? "old" : "new", line = side === "old" ? r.old : r.new;
      return r === this.marked || Boolean(s && r.kind && r.file?.path === s.path && s.side === side && line >= s.first && line <= s.last);
    };
    for (let k = start, j; k < end; k = j) {
      const r = this.base[k], top = (k - start) * m.row;
      j = k + 1;
      if (special(r)) { blocks.push(this.specialRow(r, t, m).absolute().top(top).left(0)); continue; }
      const on = selected(r);
      while (j < end && this.base[j].kind === r.kind && !special(this.base[j]) && selected(this.base[j]) === on) j++;
      const rows = this.base.slice(k, j), col = (f) => rows.map(f).join("\n");
      // Added and removed lines as in GitLab: a tinted line, a stronger tint behind the numbers.
      const tint = r.kind === "+" ? t.ansi2 : r.kind === "-" ? t.ansi1 : null;
      const number = (key) => div().w(m.gutter).flex_none().pr(6).text_right().text_color(tint ?? t.muted)
        .child(col((x) => (x[key] === undefined ? "" : String(x[key]))));
      blocks.push(h_flex().absolute().top(top).left(0).w_full().h((j - k) * m.row).line_height(`${m.row}px`)
        .when(Boolean(tint), (e) => e.bg(tint + "26")).when(on, (e) => e.bg(t.accent + "40"))
        .child(h_flex().flex_none().h_full().when(Boolean(r.kind), (e) => e.cursor_pointer())
          .when(Boolean(tint), (e) => e.bg(tint + "33")).when(on, (e) => e.bg(t.accent + "66"))
          .child(number("old")).child(number("new")))
        .child(div().w(18).flex_none().pl(4).text_color(tint ?? t.dim).child(tint ? col(() => r.kind) : "")));
    }
    return div().relative().w_full().flex_none().h((end - start) * m.row).children(blocks);
  }

  /** A file's name row, or the hidden lines above a hunk or after the last one: an arrow in the numbers shows more. */
  specialRow(r, t, m) {
    if (r.kind === "file") return this.fileHeader(r.file, t, m, false);
    const up = r.kind === "@";
    return h_flex().w_full().h(m.row).flex_none().items_center().bg(t.ansi4 + "1f").text_color(t.ansi4)
      .child(h_flex().w(m.gutters).h_full().flex_none().items_center().justify_center().bg(t.ansi4 + "26").cursor_pointer()
        .child(svg(`mods/review/expand-${up ? "up" : "down"}.svg`).size(14).text_color(t.muted)))
      .child(div().px(10).truncate().child(up ? r.text : ""));
  }

  sideRow(id, selected, t, on_click, ...children) {
    return h_flex().id(id).min_h(28).flex_none().px(8).py(3).gap(8).items_center().rounded(6).cursor_pointer()
      .when(selected, (e) => e.bg(t.accent + "33")).hover((s) => s.bg(selected ? t.accent + "40" : t.hover)).on_click(on_click).children(children);
  }

  renderTab(t) {
    const size = settings().font_size ?? 13;
    if (!this.where.cwd) return div().size_full().p(16).bg(t.background).text_color(t.dim).child("Open a review from the palette: Review changes.");
    const m = this.metrics(size), width = Math.max(300, this.longest * m.char + m.gutters + 30, m.gutters + m.card + 30);
    if (JSON.stringify(m) !== JSON.stringify(this.m) || width !== this.width) { this.m = m; this.width = width; this.invalidate({ all: true }); }
    const add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const moved = this.current !== undefined && this.branch && this.current !== this.branch;
    const open = this.comments.filter((c) => c.status === "open").length;
    const threadCount = this.parts.filter((p) => p.kind === "thread").length;
    this.stuck = this.parts.length ? this.topFile() : null;

    const range = this.pickedRange(), picked = range ? range[1] - range[0] + 1 : 0;
    const all = Boolean(this.scope) && picked === this.commits.length, made = this.sinceSent();
    const sinceRow = made > 0 && this.sideRow("since-sent", range?.[0] === 0 && range?.[1] === made - 1, t,
      (_e, cx) => { this.anchor = null; this.setPick({ newest: null, oldest: this.commits[made - 1].sha }, cx); },
      div().flex_1().font_semibold().child("New since you sent the comments"), div().text_size(11).text_color(t.accent).child(plural(made, "commit")));
    const commits = v_flex().gap(1)
      .when(Boolean(this.scope), (e) => e.child(this.sideRow("all", all, t, (_e, cx) => { this.anchor = null; this.setPick({ newest: null, oldest: this.commits[this.commits.length - 1].sha }, cx); },
        div().flex_1().font_semibold().child(`All changes since ${this.scope.base}`), div().text_size(11).text_color(t.muted).child(plural(this.commits.length, "commit")))))
      .when(Boolean(sinceRow), (e) => e.child(sinceRow))
      .child(div().px(8).pb(4).text_size(11).text_color(t.dim).child("Click a commit · Shift+click for a range"))
      .children(this.commits.map((c, i) => this.sideRow(`c-${c.sha}`, Boolean(range) && i >= range[0] && i <= range[1], t, (e, cx) => this.pickCommit(i, e.modifiers?.shift, cx),
        v_flex().flex_1().min_w(0)
          .child(this.retitling === c.sha
            ? h_flex().id("title-edit").gap(4).items_center()
              .on_click((_e, cx) => cx.stop_propagation())
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_key_down((e, cx) => { if (e.key === "escape") { this.stopTitle(); cx.stop_propagation(); } })
              .child(div().flex_1().min_w(0).h(24).px(6).flex().items_center().rounded(5).border_1().border_color(t.accent).bg(t.background)
                .child(Input.new(this.titleInput).h_full().text_size(12).text_color(t.foreground)))
              .child(this.smallIcon("title-nvim", "file-pen", t, "Edit the full commit message in Neovim", (_e, cx) => { cx.stop_propagation(); this.reword(c); }))
            : div().truncate().child(c.subject))
          .child(h_flex().gap(6).text_size(11).child(div().flex_none().text_color(t.accent).child(short(c.sha)))
            .when(i < made, (e) => e.child(badge("new", t.accent)))
            .child(div().truncate().text_color(t.muted).child(`${c.author} · ${c.when}`))),
        ...(this.unpushed?.has(c.sha) && this.hoveredCommit === c.sha && this.retitling !== c.sha
          ? [this.smallIcon(`reword-${c.sha}`, "pencil", t, "Edit the title (not pushed yet)", (_e, cx) => { cx.stop_propagation(); this.editTitle(c, cx); })] : []))
        .on_hover((on, cx) => {
          const now = on ? c.sha : this.hoveredCommit === c.sha ? null : this.hoveredCommit;
          if (now !== this.hoveredCommit) { this.hoveredCommit = now; cx.notify(); }
        })
        .when(this.retitling !== c.sha, (e) => e.tooltip(c.body ? `${c.subject}\n\n${c.body}` : c.subject))));
    const files = v_flex().gap(1).children(this.files.map((f) => {
      const parts = f.path.split("/"), name = parts.pop();
      const count = this.comments.filter((c) => c.path === f.path && c.status === "open").length;
      return this.sideRow(`f-${f.path}`, (this.chosen?.file ?? this.stuck?.file) === f, t, (_e, cx) => {
        this.chosen = { file: f, offset: null, at: Date.now() };
        this.jumpTo(this.parts.findIndex((p) => p.file === f), cx); cx.notify();
      },
        div().w(12).flex_none().text_size(11).font_semibold().text_color(fileColor(t, f.status)).child(f.status),
        v_flex().flex_1().min_w(0).child(div().truncate().child(name))
          .when(parts.length > 0, (e) => e.child(div().truncate().text_size(11).text_color(t.muted).child(parts.join("/")))),
        ...(count ? [badge(String(count), t.ansi3)] : []),
        div().flex_none().text_size(11).text_color(t.ansi2).child(`+${f.add}`), div().flex_none().text_size(11).text_color(t.ansi1).child(`−${f.del}`));
    }));
    const heading = (text) => div().px(8).pt(10).pb(4).text_size(11).font_semibold().text_color(t.foreground).child(text.toUpperCase());
    const notice = this.note || this.error, s = this.search, info = Boolean(this.note) && this.noteInfo;
    const fresh = this.comments.reduce((n, c) => n + this.unread(c), 0);
    const worker = this.sent && agents().find((x) => x.address === this.sent.address);
    const icon = (id, name, on_click, active = false) => div().id(id).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).w(28).h(28).flex().items_center().justify_center().rounded(6).border_1()
      .border_color(active ? t.accent : t.border).cursor_pointer().hover((st) => st.bg(t.hover)).on_click(on_click)
      .child(svg(`mods/review/${name}.svg`).size(16).text_color(t.foreground));

    return v_flex().id("review").relative().size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(12.5)
      .track_focus(this.handle)
      .on_window_mouse_up("left", () => this.dragEnd())
      .on_mouse_down("left", (_e, cx) => { this.handle.focus(); if (this.picker || this.keysOpen) { this.picker = null; this.keysOpen = false; cx.notify(); } })
      .on_key_down((e, cx) => {
        const mod = e.modifiers.control || e.modifiers.platform;
        // Single keys only while no text box in the review has the keyboard.
        const key = !mod && !e.modifiers.alt && !TYPING.size ? e.key : null;
        if ((e.key === "f" && mod) || key === "/") this.openSearch(cx);
        else if (key === "n" || key === "p") this.stepThread(key === "n" ? 1 : -1, cx);
        else if (key === "]" || key === "[") this.stepFile(key === "]" ? 1 : -1, cx);
        else if (key === "u") this.nextUnread(cx);
        else if (key === "G" || (key === "g" && e.modifiers.shift)) this.jumpToEdge(true, cx);
        else if (key === "g" && Date.now() - (this.lastG ?? 0) < 500) { this.lastG = 0; this.jumpToEdge(false, cx); }
        else if (key === "g") this.lastG = Date.now();
        else if ((key === "r" || key === "e") && this.threads.has(this.currentThread)) { this.request = { id: this.currentThread, action: key }; this.invalidate({ ids: [this.currentThread] }); this.now(cx); }
        else if (key === "d" && this.deps) { this.depsOpen = !this.depsOpen; cx.notify(); }
        else if (key === "o") this.openInEditor();
        else if (key === "?" || (key === "/" && e.modifiers.shift)) { this.keysOpen = !this.keysOpen; cx.notify(); }
        else if (e.key === "escape" && this.keysOpen) { this.keysOpen = false; cx.notify(); }
        // Copies the text last selected in the diff, a file name or a comment.
        else if (e.key === "c" && mod && this.copied) cx.write_to_clipboard(this.copied);
        else if (e.key === "escape" && this.picker) { this.picker = null; cx.notify(); }
        else if (e.key === "escape" && s.open) this.closeSearch(cx);
        else if (e.key === "escape" && this.depsPick) { this.depsPick = null; cx.notify(); }
        else return;
        cx.stop_propagation();
      })
      .child(h_flex().h(40).flex_none().px(14).gap(10).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child(repoName(this.where.cwd)))
        .child(div().px(7).py(1).rounded(5).bg(t.accent + "33").text_color(t.accent).font_semibold().child(this.branch || "detached HEAD"))
        .child(div().text_color(t.muted).child(all ? `${plural(picked, "commit")} since ${this.scope.base}`
          : picked === 1 ? `commit ${short(this.commits[range[0]].sha)}` : picked ? `${picked} of ${plural(this.commits.length, "commit")}` : "no commits"))
        .child(div().text_color(t.ansi2).font_semibold().child(`+${add}`)).child(div().text_color(t.ansi1).font_semibold().child(`−${del}`))
        .when(open > 0, (e) => e.child(badge(plural(open, "open comment"), t.ansi3)))
        .child(div().flex_1())
        .when(this.loading || this.busy, (e) => e.child(div().text_size(11).text_color(t.muted).child(this.busy ? "Saving…" : "Loading…")))
        .when(threadCount > 0, (e) => e.child(h_flex().gap(4).items_center()
          .child(div().text_size(11).text_color(t.muted).child(plural(threadCount, "comment")))
          .child(icon("prev-comment", "chevron-up", (_e, cx) => this.stepThread(-1, cx)).tooltip("Previous comment (p)"))
          .child(icon("next-comment", "chevron-down", (_e, cx) => this.stepThread(1, cx)).tooltip("Next comment (n)"))))
        .child(icon("comment-branch", "comment-plus", (_e, cx) => { this.commentOn(null); this.now(cx); this.pin(0); this.scroll.scroll_to_item(0); }).tooltip("Comment on the whole branch"))
        .child(icon("find", "search", (_e, cx) => (s.open ? this.closeSearch(cx) : this.openSearch(cx)), s.open).tooltip("Find (/ or Ctrl+F)"))
        .child(icon("keys", "keyboard", (_e, cx) => { this.keysOpen = !this.keysOpen; cx.notify(); }, this.keysOpen).tooltip("Keyboard shortcuts (?)"))
        .when(fresh > 0, (e) => e.child(div().id("unread").h(28).px(10).flex().items_center().rounded(6).cursor_pointer().text_size(12).font_semibold()
          .bg(t.accent + "33").text_color(t.accent).hover((b) => b.bg(t.accent + "4d")).tooltip("Go to the next comment with new replies")
          .on_click((_e, cx) => this.nextUnread(cx)).child(plural(fresh, "new reply", "new replies"))))
        .when(Boolean(this.sent), (e) => e.child(h_flex().id("working").h(28).px(10).gap(6).items_center().rounded(6).border_1().border_color(t.working).text_size(12).text_color(t.working)
          .cursor_pointer().hover((b) => b.bg(t.working + "22")).tooltip("Go to the Claude session")
          .on_click(() => { if (worker) run("pane.focus", { pane: worker.pane }); })
          .child(div().w(8).h(8).rounded(4).bg(t.working))
          .child(`Claude is working on the comments${worker ? ` · ${tabLabel(worker)}` : ""}`)))
        .when(!this.sent && (open > 0 || Boolean(this.waiting)), (e) => e.child(div().id("send").on_mouse_down("left", (_e, cx) => cx.stop_propagation()).h(28).px(12).flex().items_center().gap(6).rounded(6).cursor_pointer().text_size(12).font_semibold()
          .when(!this.waiting, (b) => b.bg(t.solid).text_color(t.solid_foreground))
          .when(Boolean(this.waiting), (b) => b.border_1().border_color(t.working).text_color(t.working))
          .on_click((_e, cx) => this.sendClicked(cx))
          .child(this.waiting ? "Waiting for Claude · cancel" : `Send ${open} to Claude`))))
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
        .child(icon("prev-match", "chevron-up", (_e, cx) => this.step(-1, cx)))
        .child(icon("next-match", "chevron-down", (_e, cx) => this.step(1, cx)))
        .child(div().text_size(11).text_color(t.muted).child("Enter next · Shift+Enter previous · Esc closes"))))
      .when(moved, (e) => e.child(div().px(14).py(4).text_size(11).text_color(t.blocked).bg(t.surface)
        .child(`The checkout is now on ${this.current || "a detached HEAD"}: this shows its commits, not ${this.branch}'s.`)))
      .when(Boolean(this.devMerged && this.scope), (e) => e.child(div().px(14).py(4).text_size(11).text_color(t.muted).bg(t.surface)
        .child(`${picked === 1 ? "This commit merges" : "These commits include a merge of"} ${this.scope?.base}: its changes show here too. "All changes since ${this.scope?.base}" leaves them out.`)))
      .when(Boolean(notice), (e) => e.child(div().px(14).py(4).text_size(11).text_color(info ? t.muted : t.ansi1).child(notice)))
      .child(h_flex().flex_1().min_h(0)
        .child(div().w(320).flex_none().h_full().relative().on_mouse_move(() => { this.hover = null; }).border_r(1).border_color(t.border).bg(t.surface)
          .child(v_flex().id("review-side").absolute().inset_0().overflow_y_scroll().p(6)
            .child(heading("Commits")).child(commits)
            .child(heading(picked === 1 ? "Files in this commit" : "Files")).child(files))
          .child(Scrollbar.vertical("review-side").absolute().inset_0()))
        .child(v_flex().flex_1().min_w(0).h_full()
          .when(Boolean(this.deps || this.depsError), (e) => e.child(depsBar(this, t)))
          .child(div().id("review-diff-area").flex_1().min_h(0).w_full().relative().text_size(size)
          .on_size_change((sz, cx) => {
            const w = sz.width / (settings().zoom ?? 1);
            if (Math.abs(w - this.diffWidth) > 1) { this.diffWidth = w; cx.notify(); }
          })
          .child(v_flex().id("review-diff").size_full().overflow_scroll().track_scroll(this.scroll).children(this.parts.map((p) => p.entity)).child(div().flex_none().h(1)))
          .child(Scrollbar.new("review-diff").absolute().inset_0())
          .when(Boolean(this.stuck?.sticky), (e) => e.child(div().absolute().top(0).left(0).right(0).child(this.fileHeader(this.stuck.file, t, m, true))))
          .when(!this.files.length && !this.loading, (e) => e.child(div().absolute().top(10).px(14).text_color(t.dim).child("No changes.")))
          .when(this.limited, (e) => e.child(div().absolute().bottom(6).right(16).text_size(11).text_color(t.dim).child(`Showing the first ${MAX_ROWS} lines`))))))
      // Last, so they draw over the diff.
      .when(this.picker !== null && this.picker !== undefined, (e) => e.child(this.sendPicker(t)))
      .when(Boolean(this.keysOpen), (e) => e.child(this.keysPanel(t)));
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

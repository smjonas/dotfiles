// Reviewing a branch's commits, like a merge request in GitLab. Two views of one mod:
// - a dialog (opened from the palette, "Review changes"): pick which commits of the focused
//   terminal's branch to review: the whole branch since dev, or from one of its commits on;
// - a tab with props { folder, on, from, branch }: the commits from `from` (excluded) to the
//   checkout's HEAD, their files and the diff, all changes together or one commit at a time.
//   HEAD is read again every few seconds, so commits made during the review show up.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { checking, closeOverlay, exec, focused, panes, props, run, settings, spaces, theme, window } from "herdr";

const MOD = "review";
const BASES = ["origin/dev", "origin/main", "origin/master"];
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_COMMITS = 40;
const MAX_ROWS = 40000;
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
      if (kind === "+") { file.add++; rows.push({ kind, new: next++, text }); continue; }
      if (kind === "-") { file.del++; rows.push({ kind, old: old++, text }); continue; }
      if (kind === " ") { rows.push({ kind, old: old++, new: next++, text }); continue; }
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

  // ---- The tab: commits, files and the diff ----

  initTab(p, cx) {
    this.where = { cwd: p?.folder, on: p?.on ?? null };
    this.from = p?.from; this.branch = p?.branch;
    this.commits = []; this.shown = null; this.files = []; this.rows = []; this.longest = 0;
    this.scroll = VirtualListScrollHandle.new();
    if (checking() || !this.where.cwd || !this.from) return;
    this.reload(cx);
    cx.timer.every(3000, (cx) => this.poll(cx));
  }

  /** Reloads when the checkout moved: a new commit, or another branch checked out. */
  poll(cx) {
    if (this.loading || window()?.visible === false) return;
    cx.spawn(async (cx) => {
      const head = (await git(["rev-parse", "HEAD"], this.where).catch(() => "")).trim();
      const branch = (await git(["branch", "--show-current"], this.where).catch(() => "")).trim();
      if ((head && head !== this.head) || branch !== this.current) this.reload(cx);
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
    this.limited = rows.length > MAX_ROWS;
    this.rows = rows.slice(0, MAX_ROWS);
    this.files = files.filter((f) => f.row < MAX_ROWS);
    let longest = 0, number = 0;
    for (const r of this.rows) {
      if (r.text && r.kind !== "@" && r.text.length > longest) longest = Math.min(r.text.length, 400);
      number = Math.max(number, r.old ?? 0, r.new ?? 0);
    }
    this.longest = longest;
    this.gutterChars = Math.max(3, String(number).length);
    this.scroll.scroll_to_item(0);
  }

  /** Puts row `row` at the top of the diff. scroll_to_item only scrolls as far as needed, which
   *  leaves a row below the view at the bottom edge: aim a screen further down then. */
  jumpTo(row, size) {
    const height = rowHeight(size), top = Math.round(this.scroll.offset().y / height);
    const rows = Math.max(1, Math.floor(this.scroll.viewport_size().height / height));
    this.scroll.scroll_to_item(row > top ? Math.min(this.rows.length - 1, row + rows - 1) : row);
  }

  show(sha, cx) {
    if (this.shown === sha) return;
    this.shown = sha; this.loading = true;
    cx.spawn(async (cx) => {
      try { await this.loadDiff(); this.error = null; }
      catch (e) { this.error = String(e.message ?? e); }
      finally { this.loading = false; cx.notify(); }
    });
    cx.notify();
  }

  diffRow(r, t, size) {
    const height = rowHeight(size), gutter = Math.ceil(this.gutterChars * charWidth(size)) + 12;
    if (r.kind === "file") {
      const f = r.file, parts = f.path.split("/"), name = parts.pop();
      return h_flex().w_full().h(height).flex_none().px(10).gap(8).items_center().bg(t.raised).border_t(1).border_color(t.border)
        .text_size(12)
        .child(div().px(5).rounded(4).bg(statusColor(t, f.status) + "33").text_color(statusColor(t, f.status)).font_semibold().child(f.status))
        .child(h_flex().child(div().text_color(t.muted).child(parts.length ? parts.join("/") + "/" : "")).child(div().font_semibold().child(name)))
        .child(div().text_color(t.ansi2).child(`+${f.add}`)).child(div().text_color(t.ansi1).child(`−${f.del}`));
    }
    if (r.kind === "@") return div().w_full().h(height).flex_none().px(10).truncate().bg(t.ansi4 + "1f").text_color(t.ansi4).child(r.text);
    // Added and removed lines as in GitLab: a tinted line, a stronger tint behind the numbers.
    const tint = r.kind === "+" ? t.ansi2 : r.kind === "-" ? t.ansi1 : null;
    const number = (n) => div().w(gutter).flex_none().pr(6).text_right().text_color(tint ?? t.muted).child(n === undefined ? "" : String(n));
    return h_flex().w_full().h(height).flex_none().when(Boolean(tint), (e) => e.bg(tint + "26"))
      .child(h_flex().flex_none().h_full().items_center().when(Boolean(tint), (e) => e.bg(tint + "33")).child(number(r.old)).child(number(r.new)))
      .child(div().w(18).flex_none().pl(4).text_color(tint ?? t.dim).child(tint ? r.kind : ""))
      .child(div().flex_1().min_w(0).truncate().text_color(r.kind === "" ? t.muted : t.foreground).child(r.text));
  }

  sideRow(id, selected, t, on_click, ...children) {
    return h_flex().id(id).min_h(28).flex_none().px(8).py(3).gap(8).items_center().rounded(6).cursor_pointer()
      .when(selected, (e) => e.bg(t.accent + "33")).hover((s) => s.bg(selected ? t.accent + "40" : t.hover)).on_click(on_click).children(children);
  }

  renderTab(t) {
    const size = settings().font_size ?? 13;
    if (!this.where.cwd || !this.from) return div().size_full().p(16).bg(t.background).text_color(t.dim).child("Open a review from the palette: Review changes.");
    const add = this.files.reduce((n, f) => n + f.add, 0), del = this.files.reduce((n, f) => n + f.del, 0);
    const moved = this.current !== undefined && this.branch && this.current !== this.branch;
    const gutter = 2 * (Math.ceil((this.gutterChars ?? 3) * charWidth(size)) + 12) + 14;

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
      return this.sideRow(`f-${f.path}`, false, t, (_e, cx) => { this.jumpTo(f.row, size); cx.notify(); },
        div().w(12).flex_none().text_size(11).font_semibold().text_color(statusColor(t, f.status)).child(f.status),
        v_flex().flex_1().min_w(0).child(div().truncate().child(name))
          .when(parts.length > 0, (e) => e.child(div().truncate().text_size(11).text_color(t.muted).child(parts.join("/")))),
        div().flex_none().text_size(11).text_color(t.ansi2).child(`+${f.add}`), div().flex_none().text_size(11).text_color(t.ansi1).child(`−${f.del}`));
    }));
    const heading = (text) => div().px(8).pt(10).pb(4).text_size(11).font_semibold().text_color(t.foreground).child(text.toUpperCase());

    return v_flex().id("review").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground).text_size(12.5)
      .child(h_flex().h(40).flex_none().px(14).gap(10).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child(repoName(this.where.cwd)))
        .child(div().px(7).py(1).rounded(5).bg(t.accent + "33").text_color(t.accent).font_semibold().child(this.branch || "detached HEAD"))
        .child(div().text_color(t.muted).child(`${plural(this.commits.length, "commit")} since ${short(this.from)}`))
        .child(div().text_color(t.ansi2).font_semibold().child(`+${add}`)).child(div().text_color(t.ansi1).font_semibold().child(`−${del}`))
        .child(div().flex_1())
        .when(this.loading, (e) => e.child(div().text_size(11).text_color(t.muted).child("Loading…")))
        .child(div().id("refresh").px(8).py(3).rounded(6).border_1().border_color(t.border).text_size(11).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.reload(cx)).child("Refresh")))
      .when(moved, (e) => e.child(div().px(14).py(4).text_size(11).text_color(t.blocked).bg(t.surface)
        .child(`The checkout is now on ${this.current || "a detached HEAD"}: this shows its commits, not ${this.branch}'s.`)))
      .when(Boolean(this.error), (e) => e.child(div().px(14).py(4).text_size(11).text_color(t.ansi1).child(this.error)))
      .child(h_flex().flex_1().min_h(0)
        .child(div().w(320).flex_none().h_full().relative().border_r(1).border_color(t.border).bg(t.surface)
          .child(v_flex().id("review-side").absolute().inset_0().overflow_y_scroll().p(6)
            .child(heading("Commits")).child(commits)
            .child(heading(this.shown ? "Files in this commit" : "Files")).child(files))
          .child(Scrollbar.vertical("review-side").absolute().inset_0()))
        .child(div().flex_1().min_w(0).h_full().relative().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
          .child(div().id("review-diff-x").size_full().overflow_x_scrollbar()
            .child(div().w_full().min_w(Math.max(300, this.longest * charWidth(size) + gutter + 30)).h_full()
              .child(v_virtual_list("review-diff", this.rows.length, rowHeight(size), (i) => String(i),
                (range) => this.rows.slice(range.start, range.end).map((r) => this.diffRow(r, t, size))).track_scroll(this.scroll).size_full())))
          .child(Scrollbar.vertical("review-diff").viewport_from_layout().absolute().inset_0())
          .when(!this.rows.length && !this.loading, (e) => e.child(div().absolute().top(10).px(14).text_color(t.dim).child("No changes.")))
          .when(this.limited, (e) => e.child(div().absolute().bottom(6).right(16).text_size(11).text_color(t.dim).child(`Showing the first ${MAX_ROWS} lines`)))));
  }

  render() {
    const t = theme();
    return props()?.overlay ? this.renderDialog(t) : this.renderTab(t);
  }
}

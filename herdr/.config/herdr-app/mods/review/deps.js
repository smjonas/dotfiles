// Where the shown commits land in the project, above the diff: one line, and on a click the project
// as a tree (tree.js) or the dependencies they add or remove as a graph (placed by graph.js), both down
// to the lines that use the other package. What counts as new, shared or two-way is up to `deps`
// (~/dotfiles/deps), which reads the Java sources from git.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, settings } from "herdr";
import { arrowPaths, label, layoutGraph, NAME, PARENT } from "./graph.js";
import { badge, button, mono, plural } from "./parts.js";
import { treeView } from "./tree.js";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
// Uses shown per dependency.
const MAX_USES = 50;
// More arrows than this are no picture anymore.
const MAX_ARROWS = 120;
const MAX_HEIGHT = 420;

/** Whether the diff touches what `deps` reads. */
const relevant = (files) => files.some((f) => f.path.endsWith(".java") && `/${f.path}`.includes("/src/main/java/"));

/** What changed from commit a to b (see arrange); null: nothing to show. */
export async function loadDeps({ a, b }, files, where) {
  if (a === b || a === EMPTY_TREE || !relevant(files)) return null;
  const r = await exec("deps", ["--json", a, b], { cwd: where.cwd, on: where.on, timeout: 60000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").pop() || "deps failed");
  return arrange(JSON.parse(r.stdout));
}

const idOf = (d) => `${d.from}>${d.to}`;

/** The line's numbers, as `deps` prints them (a new package's dependencies are all new, so it counts
 *  as one, except where two packages use each other), and the graph's arrows: { id, from, to, kind:
 *  "new" | "removed" | "existing", both, shared, uses, notes }. An existing one is the way back of a new one. */
export function arrange({ added, removed, tree }) {
  const packages = [...new Set(added.flatMap((d) => d.new_group))].sort();
  const rest = added.filter((d) => !d.new_group.length || d.reverse);
  const arrows = [
    ...added.map((d) => ({ id: idOf(d), from: d.from, to: d.to, kind: "new", both: d.reverse > 0, shared: d.shared, uses: d.uses, notes: d.notes })),
    ...removed.map((d) => ({ id: idOf(d), from: d.from, to: d.to, kind: "removed", both: false, shared: d.shared, uses: d.uses,
      notes: d.gone_group.length ? [`package gone: ${d.gone_group.join(", ")}`] : [] })),
  ];
  const ids = new Set(arrows.map((e) => e.id));
  for (const d of added) {
    const back = { from: d.to, to: d.from };
    if (d.reverse && !ids.has(idOf(back))) arrows.push({ ...back, id: idOf(back), kind: "existing", both: true, shared: false, uses: d.reverse_uses, notes: ["was there before"] });
  }
  return { list: rest.filter((d) => !d.shared).sort((x, y) => (y.reverse > 0) - (x.reverse > 0)), packages, shared: rest.filter((d) => d.shared), removed, arrows, tree };
}

const arrowText = (d) => `${d.from} → ${d.to}`;
const last = (name) => name.split(".").pop();

/** The line: what's new, most notable first, and whether it's worth more than a grey line. */
function summary({ list, packages, shared, removed, tree }) {
  const touched = tree.modules.filter((m) => m.changed), fresh = tree.modules.filter((m) => m.state === "new").length;
  const text = [
    touched.length === 1 ? `Changes ${touched[0].name}` : `Changes ${touched.length} modules${fresh ? `, ${fresh} new` : ""}`,
    list.length && (list.length === 1 ? `new dependency ${arrowText(list[0])}` : `${list.length} new dependencies: ${arrowText(list[0])}, …`),
    packages.length && (packages.length === 1 ? `new package ${packages[0]}` : `${packages.length} new packages`),
    shared.length && (list.length ? `${shared.length} on shared helpers` : `${plural(shared.length, "new dependency", "new dependencies")} on shared helpers`),
    removed.length && `${removed.length} removed`,
    !list.length && !packages.length && !shared.length && !removed.length && "no new dependencies",
  ].filter(Boolean).join(" · ");
  return { text, notable: list.length + packages.length > 0, both: new Set(list.filter((d) => d.reverse).map((d) => [d.from, d.to].sort().join())).size };
}

/** The arrows shown: without those to shared helpers, unless asked for or there are no others. */
export function shownArrows(deps, withShared) {
  const plain = deps.arrows.filter((e) => !e.shared);
  return withShared || !plain.length ? deps.arrows : plain;
}

/** The graph of the arrows shown, placed anew only when they change. */
function graphOf(tab) {
  const arrows = shownArrows(tab.deps, tab.depsShared);
  if (tab.depsGraph?.deps !== tab.deps || tab.depsGraph.count !== arrows.length) {
    tab.depsGraph = { deps: tab.deps, count: arrows.length, ...(arrows.length <= MAX_ARROWS ? layoutGraph(arrows) : { edges: null }) };
  }
  return tab.depsGraph;
}

/** The line and, when open, the graph. `tab` is the review tab: its deps, depsOpen, depsShared (are
 *  shared helpers shown), depsPick ({ arrow: id } or { box: name }, whose details show) and goToUse. */
export function depsBar(tab, t) {
  if (tab.depsError) {
    return div().px(14).py(4).flex_none().text_size(11).text_color(t.muted).border_b(1).border_color(t.border)
      .child(`Couldn't compare the package dependencies: ${tab.depsError}`);
  }
  const { text, notable, both } = summary(tab.deps);
  return v_flex().flex_none().bg(t.surface).border_b(1).border_color(t.border)
    // Not over the diff: the o key must not open the line the pointer was on before.
    .on_mouse_move(() => { tab.hover = null; })
    .child(h_flex().id("deps-line").min_h(30).px(14).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip("Where this lands in the project (d)")
      .on_click((_e, cx) => { tab.depsOpen = !tab.depsOpen; cx.notify(); })
      .child(div().w(10).flex_none().text_color(t.muted).child(tab.depsOpen ? "▾" : "▸"))
      .child(div().min_w(0).truncate().text_color(notable ? t.foreground : t.muted).when(notable, (e) => e.font_semibold()).child(text))
      .when(both > 0, (e) => e.child(badge(both === 1 ? "goes both ways" : `${both} go both ways`, t.ansi3))))
    .when(Boolean(tab.depsOpen), (e) => e.child(panel(tab, t)));
}

const colorOf = (e, t) => (e.both ? t.ansi3 : e.kind === "removed" ? t.ansi1 : t.ansi2);

const viewButton = (tab, t) => button("deps-view", tab.depsView === "graph" ? "Show the tree" : "Show the graph", t,
  (_e, cx) => { tab.depsView = tab.depsView === "graph" ? "tree" : "graph"; cx.notify(); }, { tip: "The project as a tree, or only the changed dependencies as a graph" });

function panel(tab, t) {
  const drawable = tab.deps.arrows.length > 0;
  if (tab.depsView !== "graph" || !drawable) return treeView(tab, t, drawable ? viewButton(tab, t) : null);
  const g = graphOf(tab);
  if (!g.edges) {
    return h_flex().px(32).pb(8).gap(14).items_center().text_size(12).text_color(t.muted).child(viewButton(tab, t))
      .child(`${g.count} dependencies are too many to draw. In a terminal: deps ${tab.view.a.slice(0, 10)} ${tab.view.b.slice(0, 10)}`);
  }
  const helpers = tab.deps.arrows.filter((e) => e.shared).length, choice = helpers > 0 && helpers < tab.deps.arrows.length;
  const kinds = [[g.edges.some((e) => e.kind === "new" && !e.both), "new", t.ansi2], [g.edges.some((e) => e.both), "goes both ways", t.ansi3], [g.edges.some((e) => e.kind === "removed"), "removed", t.ansi1]];
  const height = Math.min(MAX_HEIGHT, Math.max(g.h + 12, tab.depsPick ? 220 : 0));
  return v_flex().flex_none()
    .child(h_flex().px(14).pb(4).gap(14).min_h(28).items_center().text_size(11).text_color(t.muted)
      .children(kinds.filter(([on]) => on).map(([, name, color]) => h_flex().gap(5).items_center().child(div().w(14).h(2).bg(color)).child(name)))
      .child(div().flex_1().min_w(0).truncate().child("An arrow points to the package that is used. Click its number for the classes, or a box for its arrows."))
      .when(choice, (e) => e.child(button("deps-shared", `${tab.depsShared ? "Hide" : "Show"} ${plural(helpers, "arrow")} to shared helpers`, t,
        (_e, cx) => { tab.depsShared = !tab.depsShared; tab.depsPick = null; cx.notify(); }, { tip: "Packages that many others use, such as domain.enums or util.retry" })))
      .child(viewButton(tab, t)))
    .child(h_flex().h(height).items_start().border_t(1).border_color(t.border)
      .child(div().id("deps-graph").flex_1().min_w(0).h_full().overflow_scroll().bg(t.background)
        .on_click((_e, cx) => { if (tab.depsPick) { tab.depsPick = null; cx.notify(); } })
        .child(drawing(tab, g, t)))
      .when(Boolean(tab.depsPick), (e) => e.child(v_flex().id("deps-details").w(380).flex_none().h_full().overflow_y_scroll().p(8).gap(1)
        .border_l(1).border_color(t.border).children(details(tab, g, t)))));
}

function drawing(tab, g, t) {
  const pick = tab.depsPick, zoom = settings().zoom ?? 1, added = new Set(tab.deps.packages);
  const lit = (e) => !pick || (pick.arrow ? e.id === pick.arrow : e.from === pick.box || e.to === pick.box);
  const near = new Set(pick ? [pick.box, ...g.edges.filter(lit).flatMap((e) => [e.from, e.to])] : []);
  const choose = (what) => (_e, cx) => { cx.stop_propagation(); tab.depsPick = what; cx.notify(); };
  // The arrows in the background first, then the ones the pick is about.
  const order = [...g.edges.filter((e) => !lit(e)), ...g.edges.filter(lit)];
  return div().relative().flex_none().w(g.w).h(g.h)
    .children(order.flatMap((e) => {
      const color = lit(e) ? colorOf(e, t) : t.border;
      return arrowPaths(e, g, { width: pick && lit(e) ? 2.2 : 1.5, dashed: e.kind === "removed", zoom })
        .map((path) => globalThis.window.paint_path(path, color).absolute().top(0).left(0).size_full());
    }))
    .children(g.nodes.map((n) => {
      const { parent, last: name } = label(n.name), on = !pick || near.has(n.name), fresh = added.has(n.name);
      return v_flex().id(`box-${n.name}`).absolute().left(n.x).top(n.y).w(n.w).h(n.h).items_center().justify_center().rounded(7).cursor_pointer()
        .bg(t.raised).border_1().border_color(pick?.box === n.name ? t.accent : fresh && on ? t.ansi2 : t.border)
        .hover((s) => s.bg(t.hover)).tooltip(fresh ? `${n.name} (new package)` : n.name).on_click(choose({ box: n.name }))
        .font_family(mono()).text_color(on ? t.foreground : t.dim)
        .when(Boolean(parent), (e) => e.child(div().text_size(PARENT).line_height("13px").whitespace_nowrap().text_color(on ? t.muted : t.dim).child(parent)))
        .child(div().text_size(NAME).line_height("16px").whitespace_nowrap().font_semibold().child(name));
    }))
    .children(order.map((e) => {
      const color = lit(e) ? colorOf(e, t) : t.dim, { x, y, w, h } = e.label;
      return div().id(`arrow-${e.id}`).absolute().left(x).top(y).w(w).h(h).flex().items_center().justify_center().rounded(9).cursor_pointer()
        .bg(t.background).border_1().border_color(color).text_color(color).text_size(11).font_semibold()
        .hover((s) => s.bg(t.hover)).tooltip(`${arrowText(e)}: ${plural(e.uses.length, "use")}`).on_click(choose({ arrow: e.id })).child(String(e.uses.length));
    }));
}

/** Beside the graph: the classes behind the picked arrow, or the picked box's arrows. */
function details(tab, g, t) {
  const pick = tab.depsPick, rows = [];
  const title = (text, color) => div().px(8).pt(2).pb(4).flex_none().font_family(mono()).font_semibold().text_color(color ?? t.foreground).child(text);
  const note = (text) => div().px(8).flex_none().text_size(11).text_color(t.muted).child(text);
  const row = (id, tip, on_click, ...children) => v_flex().id(id).px(8).py(3).flex_none().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(tip).on_click(on_click).children(children);
  if (pick.box) {
    rows.push(title(pick.box), ...(tab.deps.packages.includes(pick.box) ? [note("new package")] : []));
    for (const [text, mine, other] of [["Uses", (e) => e.from === pick.box, (e) => e.to], ["Used by", (e) => e.to === pick.box, (e) => e.from]]) {
      const found = g.edges.filter(mine);
      if (found.length) rows.push(div().px(8).pt(8).pb(2).flex_none().text_size(11).font_semibold().text_color(t.muted).child(text));
      rows.push(...found.map((e) => row(`pick-${e.id}`, "Show the classes", (_e, cx) => { tab.depsPick = { arrow: e.id }; cx.notify(); },
        h_flex().gap(8).child(div().flex_1().min_w(0).truncate().font_family(mono()).text_color(colorOf(e, t)).child(other(e)))
          .child(div().flex_none().text_size(11).text_color(t.muted).child(`${e.kind === "new" ? "" : e.kind === "removed" ? "removed · " : "before · "}${plural(e.uses.length, "use")}`)))));
    }
    return rows;
  }
  const e = g.edges.find((x) => x.id === pick.arrow);
  if (!e) return rows;
  rows.push(title(e.from), title(`→ ${e.to}`, colorOf(e, t)), ...e.notes.map(note), div().h(6).flex_none());
  rows.push(...e.uses.slice(0, MAX_USES).map((u, i) => row(`use-${i}`, `${u.path}:${u.line}`, (_e, cx) => tab.goToUse(u, e.kind === "removed" ? "old" : "new", cx),
    div().truncate().font_family(mono()).text_size(12).child(last(u.class)),
    div().truncate().text_size(11).text_color(t.muted).child(`uses ${last(u.uses)} · line ${u.line}`))));
  if (e.uses.length > MAX_USES) rows.push(note(`… ${e.uses.length - MAX_USES} more`));
  return rows;
}

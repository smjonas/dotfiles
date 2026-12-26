// The dependencies between packages that the shown commits add or remove, above the diff: one line,
// and on a click the list behind it, down to the lines that use the other package. What counts as
// new, shared or two-way is up to `deps` (~/dotfiles/deps), which reads the Java sources from git.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec } from "herdr";
import { badge, mono, plural } from "./parts.js";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
// With no more dependencies than this, the list opens with their uses shown.
const OPEN_UP_TO = 3;
// Uses shown per dependency.
const MAX_USES = 30;

/** Whether the diff touches what `deps` reads. */
const relevant = (files) => files.some((f) => f.path.endsWith(".java") && `/${f.path}`.includes("/src/main/java/"));

/** What changed from commit a to b, in the groups the list shows; null: nothing to show. */
export async function loadDeps({ a, b }, files, where) {
  if (a === b || a === EMPTY_TREE || !relevant(files)) return null;
  const r = await exec("deps", ["--json", a, b], { cwd: where.cwd, on: where.on, timeout: 60000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").pop() || "deps failed");
  return arrange(JSON.parse(r.stdout));
}

/** As `deps` prints it: a new package's dependencies are all new, so they're one entry, except
 *  where the two use each other; new users of shared helpers are one line. */
export function arrange({ added, removed }) {
  if (!added.length && !removed.length) return null;
  const packages = [...new Set(added.flatMap((d) => d.new_group))].sort()
    .map((name) => ({ name, edges: added.filter((d) => d.from === name || d.to === name) }));
  const rest = added.filter((d) => !d.new_group.length || d.reverse);
  const list = rest.filter((d) => !d.shared).sort((x, y) => (y.reverse > 0) - (x.reverse > 0));
  return { list, packages, shared: rest.filter((d) => d.shared), removed };
}

const arrow = (d) => `${d.from} → ${d.to}`;
const last = (name) => name.split(".").pop();
const keyOf = (d) => `${d.from}>${d.to}`;

/** The dependencies whose uses are shown when the list first opens. */
export const openAtFirst = (deps) => new Set(deps && deps.list.length <= OPEN_UP_TO ? deps.list.map(keyOf) : []);

/** The line: what's new, most notable first, and whether it's worth more than a grey line. */
function summary({ list, packages, shared, removed }) {
  const text = [
    list.length && (list.length === 1 ? `New dependency: ${arrow(list[0])}` : `${list.length} new dependencies: ${arrow(list[0])}, …`),
    packages.length && (packages.length === 1 ? `new package ${packages[0].name}` : `${packages.length} new packages`),
    shared.length && (list.length ? `${shared.length} on shared helpers` : `${plural(shared.length, "new dependency", "new dependencies")} on shared helpers`),
    removed.length && `${removed.length} removed`,
  ].filter(Boolean).join(" · ");
  return { text: text[0].toUpperCase() + text.slice(1), notable: list.length + packages.length > 0, both: new Set(list.filter((d) => d.reverse).map((d) => [d.from, d.to].sort().join())).size };
}

/** The line and, when open, the list. `tab` is the review tab: its deps, depsOpen (is the list
 *  open), depsShown (keys of the entries whose uses show) and goToUse. */
export function depsBar(tab, t) {
  if (tab.depsError) {
    return div().px(14).py(4).flex_none().text_size(11).text_color(t.muted).border_b(1).border_color(t.border)
      .child(`Couldn't compare the package dependencies: ${tab.depsError}`);
  }
  const deps = tab.deps, { text, notable, both } = summary(deps);
  return v_flex().flex_none().bg(t.surface).border_b(1).border_color(t.border)
    // Not over the diff: the o key must not open the line the pointer was on before.
    .on_mouse_move(() => { tab.hover = null; })
    .child(h_flex().id("deps-line").min_h(30).px(14).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip("Dependencies between packages (d)")
      .on_click((_e, cx) => { tab.depsOpen = !tab.depsOpen; cx.notify(); })
      .child(div().w(10).flex_none().text_color(t.muted).child(tab.depsOpen ? "▾" : "▸"))
      .child(div().min_w(0).truncate().text_color(notable ? t.foreground : t.muted).when(notable, (e) => e.font_semibold()).child(text))
      .when(both > 0, (e) => e.child(badge(both === 1 ? "goes both ways" : `${both} go both ways`, t.ansi3))))
    .when(Boolean(tab.depsOpen), (e) => e.child(v_flex().id("deps-list").max_h(320).overflow_y_scroll().px(8).pb(8).gap(1).children(entries(tab, deps, t))));
}

function entries(tab, { list, packages, shared, removed }, t) {
  const heading = (text) => div().px(8).pt(8).pb(2).flex_none().text_size(11).font_semibold().text_color(t.muted).child(text);
  const entry = (id, sign, color, label, right, body) => {
    const shown = tab.depsShown.has(id);
    return [h_flex().id(`dep-${id}`).min_h(26).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { if (shown) tab.depsShown.delete(id); else tab.depsShown.add(id); cx.notify(); })
      .child(div().w(10).flex_none().text_color(t.muted).child(shown ? "▾" : "▸"))
      .child(div().flex_none().font_family(mono()).text_color(color).child(sign))
      .child(div().min_w(0).truncate().font_family(mono()).child(label))
      .children(right), ...(shown ? body() : [])];
  };
  const dim = (text) => div().flex_none().text_size(11).text_color(t.muted).child(text);
  const note = (text) => div().pl(44).pr(8).flex_none().text_size(11).text_color(t.muted).child(text);
  // A use: a click goes to its line.
  const useRow = (id, label, u, side) => h_flex().id(`use-${id}`).min_h(24).ml(36).px(8).gap(10).flex_none().items_center().rounded(6).cursor_pointer()
    .hover((s) => s.bg(t.hover)).on_click((_e, cx) => tab.goToUse(u, side, cx))
    .child(div().flex_none().font_family(mono()).child(label))
    .child(div().min_w(0).truncate().text_size(11).text_color(t.muted).child(`${u.path.split("/").pop()}:${u.line}`));
  const uses = (d, side) => [
    ...d.uses.slice(0, MAX_USES).map((u, i) => useRow(`${side}-${keyOf(d)}-${i}`, `${last(u.class)} uses ${last(u.uses)}`, u, side)),
    ...(d.uses.length > MAX_USES ? [note(`… ${d.uses.length - MAX_USES} more`)] : []),
  ];
  const dependency = (d, prefix = "") => entry(prefix + keyOf(d), "+", t.ansi2, arrow(d),
    [dim(plural(d.uses.length, "use")), ...(d.reverse ? [badge("goes both ways", t.ansi3)] : [])],
    () => [...(d.notes ?? []).map(note), ...uses(d, "new")]);
  return [
    ...list.flatMap((d) => dependency(d)),
    ...packages.flatMap((p) => {
      const out = p.edges.filter((d) => d.from === p.name), into = p.edges.filter((d) => d.to === p.name);
      const about = [out.length && `uses ${out.length}`, into.length && `used by ${into.length}`].filter(Boolean).join(" · ");
      // Its dependencies: a click goes to the first use.
      return entry(`package-${p.name}`, "+", t.ansi2, `new package ${p.name}`, [dim(about)], () => [
        ...out.map((d) => useRow(`out-${keyOf(d)}`, `uses ${d.to}`, d.uses[0], "new")),
        ...into.map((d) => useRow(`in-${keyOf(d)}`, `used by ${d.from}`, d.uses[0], "new"))]);
    }),
    ...(shared.length ? [heading("On shared helpers, which many packages use"), ...shared.flatMap((d) => dependency(d, "shared-"))] : []),
    ...(removed.length ? [heading("Removed"), ...removed.flatMap((d) => entry(`removed-${keyOf(d)}`, "−", t.ansi1, arrow(d),
      [dim(d.gone_group.length ? `package gone: ${d.gone_group.join(", ")}` : plural(d.uses.length, "use"))], () => uses(d, "old")))] : []),
  ];
}

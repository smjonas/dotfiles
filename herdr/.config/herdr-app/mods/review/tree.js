// The project as a tree, with the shown commits' changes in it: modules (each above the ones it uses),
// their packages, what a package uses and is used by, the classes behind that. Touched modules are
// open; the rest is there, closed and grey. The data is the "tree" of `deps --json`.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { badge, mono, plural } from "./parts.js";

const MAX_USES = 50, MAX_HEIGHT = 440, ROW = 23, INDENT = 20;
const last = (name) => name.split(".").pop();

/** What the rows need to look up, once per loaded tree. */
function indexed(tree) {
  if (tree.byId) return tree;
  tree.byId = new Map(tree.modules.flatMap((m) => m.groups.map((g) => [g.id, { ...g, module: m }])));
  tree.out = new Map(); tree.in = new Map();
  for (const e of tree.edges) for (const [map, id] of [[tree.out, e.from], [tree.in, e.to]]) map.set(id, [...(map.get(id) ?? []), e]);
  // Holds unless modules use each other in a circle, or a shared helper uses a module above it.
  const place = new Map([...tree.modules.filter((m) => !m.helper), ...tree.modules.filter((m) => m.helper)].map((m, i) => [m.id, i]));
  const module = (id) => tree.byId.get(id).module.id;
  tree.ordered = tree.edges.every((e) => e.state === "removed" || place.get(module(e.from)) <= place.get(module(e.to)));
  return tree;
}

/** The rows shown now: { id, depth, kind, text, open (undefined: nothing inside), ... }.
 *  `toggled`: ids of the rows a click opened or closed, to whether they're open. */
export function treeRows(data, toggled) {
  const tree = indexed(data), rows = [];
  // Adds a row and, when it's open, what's inside it.
  const add = (row, open, inside) => {
    const isOpen = inside ? toggled.get(row.id) ?? open : undefined;
    rows.push({ ...row, open: isOpen });
    if (isOpen) inside(row.depth + 1);
  };
  const nameOf = (id, home) => {
    const g = tree.byId.get(id);
    return g.module.id === home ? g.name : g.module.groups.length === 1 || g.name.endsWith(" (top level)") ? g.module.name : `${g.module.name} › ${g.name}`;
  };
  const RANK = { new: 0, removed: 1, same: 2 };
  const sorted = (edges) => [...edges].sort((a, b) => RANK[a.state] - RANK[b.state] || b.uses.length - a.uses.length || b.count - a.count);

  const dependency = (e, way, home, depth) => {
    const text = `${way === "to" && e.state !== "same" ? "uses " : ""}${nameOf(e[way], home)}`;
    const more = e.state === "same" && e.uses.length ? `${plural(e.count, "use")}, ${e.uses.length} of them new` : plural(e.count, "use");
    add({ id: `${way}|${e.from}|${e.to}`, depth, kind: "dependency", text, state: e.state, both: e.both && e.state === "new", grown: e.state === "same" && e.uses.length > 0, note: more }, false,
      e.uses.length ? (d) => {
        e.uses.slice(0, MAX_USES).forEach((u, i) => rows.push({ id: `use|${way}|${e.from}|${e.to}|${i}`, depth: d, kind: "use", text: `${last(u.class)} uses ${last(u.uses)}`, note: `line ${u.line}`, use: u, side: e.state === "removed" ? "old" : "new" }));
        if (e.uses.length > MAX_USES) rows.push({ id: `more|${way}|${e.from}|${e.to}`, depth: d, kind: "note", text: `… ${e.uses.length - MAX_USES} more` });
      } : null);
  };
  const folder = (id, depth, text, edges, way, home, note) => {
    if (edges.length) add({ id, depth, kind: "folder", text, note }, false, (d) => sorted(edges).forEach((e) => dependency(e, way, home, d)));
  };

  // With one changed package in all, that one is open too.
  const alone = tree.modules.reduce((n, m) => n + m.groups.filter((g) => g.files.length).length, 0) === 1;
  const group = (g, m, depth) => {
    const out = tree.out.get(g.id) ?? [], into = tree.in.get(g.id) ?? [];
    const changed = out.filter((e) => e.state !== "same"), plain = sorted(changed.filter((e) => !e.shared || e.both)), helpers = changed.filter((e) => e.shared && !e.both);
    const before = out.filter((e) => e.state === "same"), grown = before.filter((e) => e.uses.length).length, fresh = into.filter((e) => e.state === "new").length;
    const inside = g.files.length || out.length || into.length;
    add({ id: g.id, depth, kind: "group", text: g.name, state: g.state, changed: g.files.length, note: g.files.length ? `${g.files.length} of ${plural(Math.max(g.classes, g.files.length), "class", "classes")}` : plural(g.classes, "class", "classes") }, plain.length > 0 || (alone && g.files.length > 0), inside ? (d) => {
      plain.forEach((e) => dependency(e, "to", m.id, d));
      folder(`helpers|${g.id}`, d, `${helpers.length} changed to shared helpers`, helpers, "to", m.id);
      folder(`before|${g.id}`, d, `Already uses ${plural(before.length, "package")}`, before, "to", m.id, grown ? `${grown} used more now` : null);
      folder(`into|${g.id}`, d, `Used by ${plural(into.length, "package")}`, into, "from", m.id, fresh ? `${fresh} new` : null);
      if (g.files.length) add({ id: `files|${g.id}`, depth: d, kind: "folder", text: plural(g.files.length, "changed class", "changed classes") }, false,
        (deep) => g.files.forEach((f) => rows.push({ id: `file|${f.path}`, depth: deep, kind: "file", text: f.path.split("/").pop().replace(/\.java$/, ""), status: f.status, path: f.path })));
    } : null);
  };

  const module = (m, depth) => {
    const touched = m.groups.filter((g) => g.files.length || g.state !== "same"), rest = m.groups.filter((g) => !touched.includes(g));
    add({ id: `module|${m.id}`, depth, kind: "module", text: m.name, state: m.state, changed: m.changed, note: m.changed ? `${m.changed} of ${plural(Math.max(m.classes, m.changed), "class", "classes")}` : plural(m.classes, "class", "classes") }, m.changed > 0 && !m.helper, (d) => {
      touched.forEach((g) => group(g, m, d));
      if (!touched.length) rest.forEach((g) => group(g, m, d));
      else if (rest.length) add({ id: `rest|${m.id}`, depth: d, kind: "folder", text: `${plural(rest.length, "unchanged package")}` }, false, (deep) => rest.forEach((g) => group(g, m, deep)));
    });
  };

  for (const m of tree.modules.filter((x) => !x.helper)) module(m, 0);
  const helpers = tree.modules.filter((m) => m.helper);
  if (helpers.length) {
    const changed = helpers.reduce((n, m) => n + m.changed, 0);
    add({ id: "helpers", depth: 0, kind: "module", text: "Shared helpers", divider: true, changed, state: "same", note: `${changed ? `${plural(changed, "class", "classes")} changed · ` : ""}${helpers.map((m) => m.name).join(", ")}` }, false,
      (d) => helpers.forEach((m) => module(m, d)));
  }
  return rows;
}

/** The tree, under the line above the diff. `tab`: deps, treeOpen, goToUse, goToFile. `extra`: a button at its top right. */
export function treeView(tab, t, extra) {
  const rows = treeRows(tab.deps.tree, tab.treeOpen);
  const ordered = tab.deps.tree.ordered;
  return v_flex().flex_none()
    .child(h_flex().px(14).pb(4).gap(14).min_h(28).items_center().text_size(11).text_color(t.muted)
      .child(div().flex_1().min_w(0).truncate().child(`${ordered ? "A module only uses modules below it. " : ""}Yellow: how many of its classes changed, not counting tests.`))
      .children(extra ? [extra] : []))
    .child(v_flex().id("project-tree").max_h(MAX_HEIGHT).overflow_y_scroll().border_t(1).border_color(t.border).bg(t.background).py(4)
      .children(rows.map((r) => rowView(tab, r, t))));
}

function rowView(tab, r, t) {
  const tint = r.both ? t.ansi3 : r.state === "new" ? t.ansi2 : r.state === "removed" ? t.ansi1 : null;
  const package_ = r.kind === "module" || r.kind === "group";
  const color = package_ ? (r.changed || tint ? t.foreground : t.muted) : tint ?? (r.kind === "use" || r.kind === "file" || r.grown ? t.foreground : t.muted);
  const click = r.use ? (cx) => tab.goToUse(r.use, r.side, cx) : r.path ? (cx) => tab.goToFile(r.path, cx)
    : r.open !== undefined ? (cx) => { tab.treeOpen.set(r.id, !r.open); cx.notify(); } : null;
  return h_flex().id(`tree-${r.id}`).h(ROW).flex_none().pl(14 + r.depth * INDENT).pr(14).gap(7).items_center()
    .when(Boolean(r.divider), (e) => e.border_t(1).border_color(t.border))
    .when(Boolean(click), (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => click(cx)))
    .child(div().w(10).flex_none().text_color(t.muted).child(r.open === undefined ? "" : r.open ? "▾" : "▸"))
    .when(r.kind === "dependency" && Boolean(tint), (e) => e.child(div().flex_none().font_family(mono()).text_color(tint).child(r.state === "removed" ? "−" : "+")))
    .when(r.kind === "file", (e) => e.child(div().w(10).flex_none().text_size(11).text_color(r.status === "A" ? t.ansi2 : r.status === "D" ? t.ansi1 : t.ansi3).child(r.status)))
    .child(div().min_w(0).truncate().text_color(color).when(r.kind !== "folder" && r.kind !== "note", (e) => e.font_family(mono()))
      .when(r.kind === "module" || (r.kind === "group" && Boolean(r.changed)), (e) => e.font_semibold()).child(r.text))
    .when(package_ && r.state !== "same", (e) => e.child(badge(r.state, tint)))
    .when(Boolean(r.both), (e) => e.child(badge("goes both ways", t.ansi3)))
    .when(Boolean(r.note), (e) => e.child(div().flex_none().text_size(11).text_color(r.changed && package_ ? t.ansi3 : t.dim).child(r.note)));
}

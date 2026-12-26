// What the shown commits change in the project's structure, above the diff: one line, and on a click
// the modules before and after (map.js), with what the picture can't show listed beside or below it.
// The data is the "tree" of `deps --json` (~/dotfiles/deps), which reads the Java sources from git.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, settings } from "herdr";
import { arrowAt, arrowPaths, COUNT, directArrow, layoutMap, moduleMap, NAME, wayBetween } from "./map.js";
import { badge, mono, plural } from "./parts.js";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
// Uses shown per dependency.
const MAX_USES = 50;
const MAX_HEIGHT = 420, LIST_HEIGHT = 170, LIST_WIDTH = 400;
// The pictures shrink to fit, down to this; then they scroll.
const MIN_SCALE = 0.7;
// How near an arrow the pointer has to be, in px.
const REACH = 7;

/** Whether the diff touches what `deps` reads. */
const relevant = (files) => files.some((f) => f.path.endsWith(".java") && `/${f.path}`.includes("/src/main/java/"));

/** What changed from commit a to b (see arrange); null: nothing to show. */
export async function loadDeps({ a, b }, files, where) {
  if (a === b || a === EMPTY_TREE || !relevant(files)) return null;
  const r = await exec("deps", ["--json", a, b], { cwd: where.cwd, on: where.on, timeout: 60000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").pop() || "deps failed");
  return arrange(JSON.parse(r.stdout).tree);
}

const last = (name) => name.split(".").pop();
const changed = (x) => x.state !== "same";

/** → { map, layout, modules (new or gone), links (new or gone, between modules), packages: the new or gone
 *  dependencies between packages that no link stands for, quiet: how many more go to shared helpers,
 *  fresh: new packages in modules that were there, cycles }. */
export function arrange(tree) {
  const map = moduleMap(tree), home = new Map(tree.modules.flatMap((m) => m.groups.map((g) => [g.id, { ...g, module: m }])));
  const link = new Map(map.links.map((l) => [l.id, l]));
  const nameOf = (id) => {
    const { name, module: m } = home.get(id);
    return m.groups.length === 1 || name.endsWith(" (top level)") ? m.name : `${m.name} › ${name}`;
  };
  // Several packages in a row; the module comes first if it's the same for all.
  const wayOf = (ids) => {
    const { module: m } = home.get(ids[0]);
    return ids.every((id) => home.get(id).module === m) ? `${m.name}: ${ids.map((id) => home.get(id).name).join(" → ")}` : ids.map(nameOf).join(" → ");
  };
  // A new package's own dependencies are all new: the package is the news, not each of them.
  const own = (e) => [e.from, e.to].some((id) => changed(home.get(id)));
  const inside = tree.edges.filter((e) => changed(e) && !own(e) && !changed(link.get(`${home.get(e.from).module.id}>${home.get(e.to).module.id}`) ?? { state: "same" }));
  const loud = inside.filter((e) => !e.shared || e.both);
  for (const l of map.links) l.edges = l.edges.map((e) => ({ ...e, text: wayOf([e.from, e.to]) }));
  return {
    map, layout: map.drawn.length ? layoutMap(map) : null,
    modules: tree.modules.filter(changed), touched: tree.modules.filter((m) => m.changed), links: map.links.filter(changed),
    packages: loud.map((e) => ({ id: `${e.from}>${e.to}`, text: wayOf([e.from, e.to]), state: e.state, uses: e.uses, user: nameOf(e.from), target: nameOf(e.to),
      users: tree.edges.filter((x) => x.to === e.to && x.state !== "new").map((x) => nameOf(x.from)), used: tree.edges.filter((x) => x.from === e.from && x.state !== "new").map((x) => nameOf(x.to)) })),
     quiet: inside.length - loud.length,
    fresh: [...home.values()].filter((g) => changed(g) && !changed(g.module)).map((g) => ({ name: nameOf(g.id), state: g.state, classes: g.classes })),
    cycles: { ...tree.cycles, new: tree.cycles.new.map((steps) => ({ steps, text: [...steps.map((s) => s.from), steps[0].from].join(" → ") })) },
  };
}

/** The line, and whether it's worth more than a grey one: only if modules or cycles changed. */
function summary({ map, modules, touched, links, packages, fresh, cycles }) {
  const nameOf = (id) => map.modules.get(id).name;
  // A new module's links are part of the news that it's there.
  const rest = links.filter((l) => ![l.from, l.to].some((id) => changed(map.modules.get(id))));
  const say = (state, one) => {
    const found = rest.filter((l) => l.state === state);
    return found.length === 1 ? `${one}: ${nameOf(found[0].from)} → ${nameOf(found[0].to)}` : found.length > 1 && `${found.length} ${one.replace("module link", "module links")}`;
  };
  const inside = packages.filter((e) => e.state === "new").length, added = fresh.filter((g) => g.state === "new").length;
  const text = [
    touched.length === 1 ? `Changes ${touched[0].name}` : `Changes ${touched.length} modules`,
    ...modules.map((m) => `${m.state === "new" ? "new module" : "module gone:"} ${m.name}`),
    say("new", "new module link"), say("removed", "removed module link"),
    !modules.length && !rest.length && "same module structure",
    added && plural(added, "new package"), inside && plural(inside, "new package dependency", "new package dependencies"),
  ].filter(Boolean).join(" · ");
  return { text, notable: modules.length + rest.length + cycles.new.length > 0 };
}

/** The line and, when open, the panel. `tab` is the review tab: its deps, depsOpen, diffWidth, depsPick
 *  ({ module: id }, { link: id }, { dependency: id } or { cycle: index }, whose details show), depsHover (the id of the
 *  link whose arrow the pointer is on) and goToUse. */
export function depsBar(tab, t) {
  if (tab.depsError) {
    return div().px(14).py(4).flex_none().text_size(11).text_color(t.muted).border_b(1).border_color(t.border)
      .child(`Couldn't compare the dependencies: ${tab.depsError}`);
  }
  const { text, notable } = summary(tab.deps), loops = tab.deps.cycles.new.length + (tab.deps.links.some((l) => l.cycle && l.state === "new") ? 1 : 0);
  return v_flex().flex_none().bg(t.surface).border_b(1).border_color(t.border)
    // Not over the diff: the o key must not open the line the pointer was on before.
    .on_mouse_move(() => { tab.hover = null; })
    .child(h_flex().id("deps-line").min_h(30).px(14).gap(8).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip("The modules before and after (d)")
      .on_click((_e, cx) => { tab.depsOpen = !tab.depsOpen; cx.notify(); })
      .child(div().w(10).flex_none().text_color(t.muted).child(tab.depsOpen ? "▾" : "▸"))
      .child(div().min_w(0).truncate().text_color(notable ? t.foreground : t.muted).when(notable, (e) => e.font_semibold()).child(text))
      .when(loops > 0, (e) => e.child(badge(loops === 1 ? "new cycle" : `${loops} new cycles`, t.ansi3))))
    .when(Boolean(tab.depsOpen), (e) => e.child(panel(tab, t)));
}

/** The links that were there before to the module a new link goes to: its precedent. */
const precedents = (map, l) => (l?.state === "new" ? map.links.filter((x) => x.to === l.to && x.state !== "new") : []);

const colorOf = (l, t) => (l.state === "removed" ? t.ansi1 : l.cycle ? t.ansi3 : l.state === "new" ? t.ansi2 : t.dim);

function panel(tab, t) {
  const { layout, modules, links } = tab.deps;
  if (!layout) return rows(tab, t).px(6).pb(8).max_h(MAX_HEIGHT);
  const two = modules.length > 0 || links.some((l) => !l.helper || l.cycle);
  const room = two ? (tab.diffWidth - 1) / 2 : tab.diffWidth - LIST_WIDTH;
  const scale = Math.min(1, Math.max(MIN_SCALE, room / layout.w));
  const height = Math.min(MAX_HEIGHT, Math.ceil(layout.h * scale) + 30);
  const picture = (side, title) => v_flex().flex_1().min_w(0).h_full()
    .child(div().px(14).pt(6).flex_none().h(24).text_size(11).font_semibold().text_color(t.muted).child(title))
    .child(div().id(`modules-${side}`).flex_1().min_h(0).overflow_scroll()
      .on_click((_e, cx) => { if (tab.depsPick) { tab.depsPick = null; cx.notify(); } })
      .child(drawing(tab, side, scale, t)));
  if (!two) {
    return h_flex().h(Math.max(height, 200)).items_start().border_t(1).border_color(t.border).bg(t.background)
      .child(picture("after", "Modules, the same before and after"))
      .child(rows(tab, t).w(LIST_WIDTH).flex_none().h_full().p(6).border_l(1).border_color(t.border));
  }
  return v_flex().flex_none().border_t(1).border_color(t.border).bg(t.background)
    .child(h_flex().h(height).items_start().child(picture("before", "Before"))
      .child(div().w(1).h_full().flex_none().bg(t.border)).child(picture("after", "After")))
    .child(rows(tab, t).h(LIST_HEIGHT).p(6).border_t(1).border_color(t.border));
}

/** One side's modules and links. What the other side doesn't have leaves a gap, so the rest stays in place. */
function drawing(tab, side, scale, t) {
  const { layout: g, map } = tab.deps, pick = tab.depsPick, zoom = settings().zoom ?? 1, gone = side === "before" ? "new" : "removed";
  const links = map.links.filter((l) => l.state !== gone);
  const before = new Set(pick?.link ? precedents(map, map.links.find((l) => l.id === pick.link)).map((l) => l.id) : []);
  const lit = (l) => (pick?.module ? l.from === pick.module || l.to === pick.module : pick?.link ? l.id === pick.link || before.has(l.id) : true);
  const near = pick?.module || pick?.link ? new Set([pick.module, ...links.filter(lit).flatMap((l) => [l.from, l.to])]) : null;
  const choose = (what) => (_e, cx) => { cx.stop_propagation(); tab.depsPick = what; cx.notify(); };
  // Precedents show even if the picture leaves them out otherwise.
  const extra = links.filter((l) => before.has(l.id) && !g.arrows.some((a) => a.id === l.id)).map((l) => directArrow(l, g)).filter(Boolean);
  const arrows = [...g.arrows.filter((l) => l.state !== gone), ...extra].sort((a, b) => lit(a) - lit(b) || (a.state !== "same") - (b.state !== "same"));
  const px = (n) => n * scale;
  // Paths take no clicks: the picture finds the arrow under the pointer. By shares of its size, so the zoom doesn't matter.
  const at = (e) => (e.bounds?.width && e.local_position ? arrowAt(g, arrows, { x: (e.local_position.x / e.bounds.width) * g.w, y: (e.local_position.y / e.bounds.height) * g.h }, REACH / scale)?.id ?? null : null);
  const hover = (id, cx) => { if (tab.depsHover !== id) { tab.depsHover = id; cx.notify(); } };
  const hovered = (l) => l.id === tab.depsHover;
  return div().id(`picture-${side}`).relative().flex_none().w(px(g.w)).h(px(g.h))
    .when(Boolean(tab.depsHover), (e) => e.cursor_pointer())
    .on_mouse_move((e, cx) => hover(at(e), cx)).on_hover((on, cx) => { if (!on) hover(null, cx); })
    .on_mouse_down("left", (e) => { tab.depsPressed = at(e); })
    // Not on an arrow: goes on to what's behind, which ends the pick.
    .on_click((e, cx) => { if (tab.depsPressed) choose({ link: tab.depsPressed })(e, cx); })
    .children(arrows.flatMap((l) => arrowPaths(l, g, { width: hovered(l) ? 2.6 : l.state === "same" && !(near && lit(l)) ? 1.2 : 2, dashed: l.state === "removed", zoom, scale })
      .map((path) => globalThis.window.paint_path(path, (hovered(l) || before.has(l.id)) && l.state === "same" && !l.cycle ? t.accent : !lit(l) && !hovered(l) ? t.border : near && l.state === "same" && !l.cycle ? t.muted : colorOf(l, t)).absolute().top(0).left(0).size_full())))
    .children(g.boxes.filter((b) => b.module.state !== gone).map(({ module: m, x, y, w, h }) => {
      const on = !near || near.has(m.id), count = side === "after" && m.changed > 0;
      return h_flex().id(`module-${side}-${m.id}`).absolute().left(px(x)).top(px(y)).w(px(w)).h(px(h)).gap(px(6)).items_center().justify_center().rounded(px(6)).cursor_pointer()
        .bg(t.raised).border_1().border_color(pick?.module === m.id ? t.accent : m.state === "new" ? t.ansi2 : m.state === "removed" ? t.ansi1 : t.border)
        .hover((s) => s.bg(t.hover)).on_click(choose({ module: m.id }))
        .tooltip(`${m.name}: ${plural(m.classes, "class", "classes")}${m.changed ? `, ${m.changed} changed` : ""}`)
        .font_family(mono()).whitespace_nowrap().text_color(on ? t.foreground : t.dim)
        .child(div().text_size(px(NAME)).when(count, (e) => e.font_semibold()).child(m.name))
        .when(count, (e) => e.child(div().text_size(px(COUNT)).text_color(on ? t.ansi3 : t.dim).child(String(m.changed))));
    }))
    .children(arrows.filter((l) => l.label).map((l) => {
      const color = lit(l) ? colorOf(l, t) : t.dim, { x, y, w, h } = l.label;
      return div().id(`link-${side}-${l.id}`).absolute().left(px(x)).top(px(y)).w(px(w)).h(px(h)).flex().items_center().justify_center().rounded(px(8)).cursor_pointer()
        .bg(t.background).border_1().border_color(color).text_color(color).text_size(px(11)).font_semibold()
        .hover((s) => s.bg(t.hover)).tooltip(`${map.modules.get(l.from).name} → ${map.modules.get(l.to).name}: ${plural(l.count, "use")}`).on_click(choose({ link: l.id })).child(String(l.count));
    }));
}

/** What the picture can't show, or the details of what was picked. */
function rows(tab, t) {
  return v_flex().id("deps-rows").overflow_y_scroll().children(tab.depsPick ? details(tab, t) : facts(tab, t));
}

const row = (id, t, on_click, ...children) => h_flex().id(id).px(8).py(2).gap(8).flex_none().items_center().text_size(12).rounded(6)
  .when(Boolean(on_click), (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => on_click(cx))).children(children);
const code = (text, color) => div().min_w(0).truncate().font_family(mono()).text_color(color).child(text);
const note = (text, t) => div().px(8).py(2).flex_none().text_size(11).text_color(t.muted).child(text);
const small = (text, t) => div().flex_none().text_size(11).text_color(t.muted).child(text);
const sign = (x) => (x.state === "removed" ? "− " : "+ ");

function facts(tab, t) {
  const { map, links, packages, quiet, fresh, cycles } = tab.deps, nameOf = (id) => map.modules.get(id).name, out = [];
  const pick = (what) => (cx) => { tab.depsPick = what; cx.notify(); };
  cycles.new.forEach((c, i) => out.push(row(`cycle-${i}`, t, pick({ cycle: i }), code(`↻ ${c.text}`, t.ansi3), small("new cycle", t))));
  for (const e of packages) out.push(row(`package-${e.id}`, t, pick({ dependency: e.id }), code(sign(e) + e.text, colorOf(e, t)), small(plural(e.uses.length, "use"), t)));
  for (const g of fresh) out.push(row(`fresh-${g.name}`, t, null, code(`${sign(g)}${g.name}`, colorOf(g, t)), small(g.state === "new" ? `new package, ${plural(g.classes, "class", "classes")}` : "package gone", t)));
  // The picture leaves these out. A new module's are as expected as its other links.
  for (const l of links.filter((x) => x.helper && !x.cycle && ![x.from, x.to].some((id) => changed(map.modules.get(id))))) {
    out.push(row(`helper-${l.id}`, t, pick({ link: l.id }), code(`${sign(l)}${nameOf(l.from)} → ${nameOf(l.to)}`, colorOf(l, t)), small(plural(l.count, "use"), t)));
  }
  const listed = out.length > 0;
  if (!listed && !quiet) out.push(note(links.length ? "No other new or removed dependencies." : "No new or removed dependencies.", t));
  if (quiet) out.push(note(`${plural(quiet, listed ? "more changed dependency" : "changed dependency", listed ? "more changed dependencies" : "changed dependencies")} on shared helper packages`, t));
  out.push(note(!cycles.before && !cycles.after ? "No cycles between packages" : `Packages in a cycle: ${cycles.before === cycles.after ? `${cycles.after}, as before` : `${cycles.before} → ${cycles.after}`}`, t));
  const left = [map.helpers.length && `${map.helpers.map((m) => m.name).join(", ")} (used by most modules)`, map.alone.length && `${map.alone.map((m) => m.name).join(", ")} (uses only those)`,
    tab.deps.layout && "links that a longer way already shows"].filter(Boolean);
  if (left.length) out.push(note(`Not drawn: ${left.join(" · ")}. Click a module for all its links.`, t));
  return out;
}

/** Rows on whether a new dependency has precedent: who used the same before, and what its user used. */
function precedent(tab, l, t) {
  const { map } = tab.deps, nameOf = (id) => map.modules.get(id).name, target = map.modules.get(l.to), user = map.modules.get(l.from);
  const before = map.links.filter((x) => x.state !== "new"), into = precedents(map, l), too = map.links.filter((x) => x.to === l.to && x.state === "new" && x.id !== l.id);
  const mine = before.filter((x) => x.from === l.from), way = wayBetween(before, l.from, l.to);
  const chips = (title, found, other) => h_flex().px(8).py(2).gap(6).flex_wrap().flex_none().items_center().child(small(title, t))
    .children([...found].sort((a, b) => b.count - a.count).map((x) => div().id(`near-${other}-${x.id}`).px(6).rounded(5).flex_none().bg(t.raised).font_family(mono()).text_size(12)
      .text_color(x.state === "new" ? t.ansi2 : other === "from" ? t.accent : t.foreground).tooltip(plural(x.count, "use"))
      .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { tab.depsPick = { link: x.id }; cx.notify(); }).child(nameOf(x[other]))));
  return [
    into.length ? chips(`${target.name} was already used by ${plural(into.length, "module")}:`, into, "from")
      : note(target.state === "new" ? `No precedent: ${target.name} is a new module` : `No precedent: nothing used ${target.name} before`, t),
    ...(too.length ? [chips("Also new:", too, "from")] : []),
    ...(way ? [note(`${user.name} already used it indirectly: ${way.map(nameOf).join(" → ")}`, t)] : target.state !== "new" && user.state !== "new" ? [note(`${user.name} didn't use it indirectly either`, t)] : []),
    user.state === "new" ? note(`${user.name} is a new module`, t) : mine.length ? chips(`${user.name} already used:`, mine, "to") : note(`${user.name} used no other module before`, t),
  ];
}

/** The same for a dependency between packages, by name. */
function packagePrecedent(e, t) {
  const line = (title, names) => note(names.length ? `${title} ${plural(names.length, "package")}: ${names.join(", ")}` : `${title} no package`, t);
  return [line(`${e.target} was already used by`, e.users), line(`${e.user} already used`, e.used)];
}

function details(tab, t) {
  const { map, packages } = tab.deps, pick = tab.depsPick, nameOf = (id) => map.modules.get(id).name;
  const back = row("deps-back", t, (cx) => { tab.depsPick = null; cx.notify(); }, small("← Back (Esc)", t));
  if (pick.module) {
    const m = map.modules.get(pick.module);
    const side = (title, mine, other) => {
      const found = map.links.filter(mine).sort((a, b) => changed(b) - changed(a) || b.count - a.count);
      return [note(`${title} ${plural(found.filter((l) => l.state !== "removed").length, "module")}`, t), h_flex().px(8).pb(4).gap(6).flex_wrap().flex_none()
        .children(found.map((l) => div().id(`near-${l.id}`).px(6).rounded(5).flex_none().bg(t.raised).font_family(mono()).text_size(12)
          .text_color(changed(l) || l.cycle ? colorOf(l, t) : t.foreground).tooltip(plural(l.count, "use"))
          .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { tab.depsPick = { link: l.id }; cx.notify(); })
          .child(`${changed(l) ? sign(l) : ""}${nameOf(other(l))} ${l.count}`)))];
    };
    return [back, row("deps-title", t, null, code(m.name, t.foreground), small(m.changed ? `${m.changed} of ${plural(Math.max(m.classes, m.changed), "class", "classes")} changed` : plural(m.classes, "class", "classes"), t)),
      ...side("Uses", (l) => l.from === m.id, (l) => l.to), ...side("Used by", (l) => l.to === m.id, (l) => l.from)];
  }
  if (pick.cycle !== undefined) {
    return [back, ...(tab.deps.cycles.new[pick.cycle]?.steps ?? []).flatMap((s, n) => [
      row(`step-${n}`, t, null, code(`${s.from} → ${s.to}`, s.state === "new" ? t.ansi2 : t.foreground), small(s.state === "new" ? "new" : "was there before", t)),
      ...s.uses.slice(0, MAX_USES).map((u, i) => row(`use-${n}-${i}`, t, (cx) => tab.goToUse(u, "new", cx), code(`  ${last(u.class)} uses ${last(u.uses)}`, t.muted), small(`line ${u.line}`, t)))])];
  }
  const l = pick.link && map.links.find((x) => x.id === pick.link), e = l ? { ...l, text: `${nameOf(l.from)} → ${nameOf(l.to)}` } : packages.find((x) => x.id === pick.dependency);
  if (!e) return [back];
  // A link that was there before: what changed in it first, then all of it by package.
  if (l?.state === "same") {
    const inside = [...l.edges].sort((a, b) => changed(b) - changed(a) || b.uses.length - a.uses.length || b.count - a.count);
    const uses = inside.flatMap((x) => x.uses.map((u) => ({ ...u, state: x.state === "removed" ? "removed" : "new" })));
    return [back, row("deps-title", t, null, code(e.text, t.foreground), small(plural(l.count, "use"), t)),
      ...(uses.length ? [note("Changed", t)] : []),
      ...uses.slice(0, MAX_USES).map((u, i) => row(`use-${i}`, t, (cx) => tab.goToUse(u, u.state === "removed" ? "old" : "new", cx),
        code(`${sign(u)}${last(u.class)} uses ${last(u.uses)}`, colorOf(u, t)), small(`line ${u.line}`, t))),
      ...(uses.length > MAX_USES ? [note(`… ${uses.length - MAX_USES} more`, t)] : []),
      note(uses.length ? "All, by package" : "Nothing changed here. By package:", t),
      ...inside.filter((x) => x.state !== "removed").map((x) => row(`part-${x.from}>${x.to}`, t, null, code(x.text, t.foreground), small(plural(x.count, "use"), t)))];
  }
  return [back, row("deps-title", t, null, code(sign(e) + e.text, colorOf(e, t)), small(plural(e.uses.length, "use"), t)),
    ...(e.state !== "new" ? [] : l ? precedent(tab, l, t) : packagePrecedent(e, t)),
    ...(e.state === "new" ? [note("Classes behind it", t)] : []),
    ...e.uses.slice(0, MAX_USES).map((u, i) => row(`use-${i}`, t, (cx) => tab.goToUse(u, e.state === "removed" ? "old" : "new", cx),
      code(`${last(u.class)} uses ${last(u.uses)}`, t.foreground), small(`line ${u.line}`, t))),
    ...(e.uses.length > MAX_USES ? [note(`… ${e.uses.length - MAX_USES} more`, t)] : [])];
}

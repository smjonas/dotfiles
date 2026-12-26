// The project's modules as a picture, before and after the shown commits: users above what they use.
// Only what's needed to see the structure: modules that most others use are named beside it, and an
// arrow that a longer way already implies is left out, unless the commits add or remove it.
import { PathBuilder } from "gpui-kit";
import dagre from "./vendor/dagre.js";

const MARGIN = 10, HEAD = 7;
// JetBrains Mono's characters are 0.6 × the font size wide; a little more, for other fonts.
const CHAR = 0.62;
export const NAME = 12, COUNT = 10.5;

/** Whether a way leads from `from` to `to`, other than the link between them itself. */
function connected(links, from, to) {
  const seen = new Set([from]), queue = [from];
  while (queue.length) {
    const at = queue.pop();
    for (const l of links) {
      if (l.from !== at || seen.has(l.to) || (at === from && l.to === to)) continue;
      if (l.to === to) return true;
      seen.add(l.to); queue.push(l.to);
    }
  }
  return false;
}

/** The tree of `deps --json` → { modules: Map by id, links, drawn, helpers, alone }. A link is what
 *  one module uses of another: { id, from, to, state: "same" | "new" | "removed", count, uses, edges
 *  (the dependencies between their packages), helper (goes to a module most others use), cycle }. `drawn`: the links in the picture; `helpers` and
 *  `alone`: the modules that aren't in it. */
export function moduleMap(tree) {
  const modules = new Map(tree.modules.map((m) => [m.id, m])), home = new Map(tree.modules.flatMap((m) => m.groups.map((g) => [g.id, m.id])));
  const found = new Map();
  for (const e of tree.edges) {
    const from = home.get(e.from), to = home.get(e.to), id = `${from}>${to}`;
    if (from === to) continue;
    if (!found.has(id)) found.set(id, { id, from, to, edges: [] });
    found.get(id).edges.push(e);
  }
  const links = [...found.values()].map(({ edges, ...l }) => {
    const state = ["new", "removed"].find((s) => edges.every((e) => e.state === s)) ?? "same";
    const now = state === "removed" ? edges : edges.filter((e) => e.state !== "removed");
    return { ...l, edges, state, count: now.reduce((n, e) => n + e.count, 0), uses: state === "same" ? [] : edges.flatMap((e) => e.uses), helper: modules.get(l.to).helper };
  });
  const after = links.filter((l) => l.state !== "removed"), before = links.filter((l) => l.state !== "new");
  for (const l of links) {
    const side = l.state === "removed" ? before : after;
    l.cycle = side.some((x) => x.from === l.to && x.to === l.from) || connected(side, l.to, l.from);
  }
  const shown = links.filter((l) => !l.helper || l.cycle);
  let same = shown.filter((l) => l.state === "same");
  for (const l of [...same]) if (!l.cycle && connected(same, l.from, l.to)) same = same.filter((x) => x !== l);
  const drawn = [...same, ...shown.filter((l) => l.state !== "same")], boxes = new Set(drawn.flatMap((l) => [l.from, l.to]));
  const out = tree.modules.filter((m) => !boxes.has(m.id));
  return { modules, links, drawn, helpers: out.filter((m) => m.helper), alone: out.filter((m) => !m.helper) };
}

/** Where the boxes and arrows go, the same for both pictures: { w, h, boxes: [{ module, x, y, w, h }],
 *  arrows: [{ ...link, points, label: { x, y, w, h } }] }; boxes and labels by their top left corner. */
export function layoutMap({ modules, drawn }) {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "TB", nodesep: 14, edgesep: 10, ranksep: 22, marginx: MARGIN, marginy: MARGIN });
  g.setDefaultEdgeLabel(() => ({}));
  for (const id of new Set(drawn.flatMap((l) => [l.from, l.to]))) {
    const m = modules.get(id);
    g.setNode(id, { width: Math.ceil((m.name.length * NAME + (m.changed ? (String(m.changed).length + 1) * COUNT : 0)) * CHAR) + 20, height: 26 });
  }
  for (const l of drawn) g.setEdge(l.from, l.to, l.state === "same" ? {} : { width: String(l.count).length * 7 + 14, height: 17, labelpos: "c" });
  dagre.layout(g);
  const corner = (b) => ({ x: b.x - b.width / 2, y: b.y - b.height / 2, w: b.width, h: b.height });
  return {
    w: Math.ceil(g.graph().width), h: Math.ceil(g.graph().height),
    boxes: g.nodes().map((id) => ({ module: modules.get(id), ...corner(g.node(id)) })),
    arrows: drawn.map((l) => {
      const at = g.edge(l.from, l.to);
      return { ...l, points: ends(at.points, g.node(l.from), g.node(l.to)), label: l.state === "same" ? null : corner(at) };
    }),
  };
}

/** The points with both ends on the boxes' lower or upper sides. */
function ends(points, from, to) {
  const out = points.map((p) => ({ x: p.x, y: p.y })), down = to.y >= from.y ? 1 : -1;
  const side = (p, box, dir) => {
    p.y = box.y + dir * box.height / 2;
    p.x = Math.max(box.x - box.width / 2 + 9, Math.min(box.x + box.width / 2 - 9, p.x));
  };
  side(out[0], from, down);
  side(out[out.length - 1], to, -down);
  return out;
}

/** The shortest way from one module to another over the links, as ids with both ends; null: none. */
export function wayBetween(links, from, to) {
  const came = new Map([[from, null]]), queue = [from];
  for (const at of queue) {
    for (const l of links) {
      if (l.from !== at || came.has(l.to)) continue;
      came.set(l.to, at); queue.push(l.to);
    }
  }
  if (!came.has(to)) return null;
  const way = [to];
  while (came.get(way[0]) !== null) way.unshift(came.get(way[0]));
  return way;
}

/** An arrow for a link that has no place in the layout: straight from box to box; null: one isn't there. */
export function directArrow(l, { boxes }) {
  const [from, to] = [l.from, l.to].map((id) => boxes.find((b) => b.module.id === id)).map((b) => b && { x: b.x + b.w / 2, y: b.y + b.h / 2, width: b.w, height: b.h });
  return from && to ? { ...l, label: null, points: ends([from, to], from, to) } : null;
}

/** Points along the arrow's curve, close enough together to measure a distance to it. */
function along({ points }) {
  const out = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    // The curve of arrowPaths: its control points are halfway down, below a and above b.
    for (let n = 1; n <= 12; n++) {
      const s = n / 12, bend = s * s * (3 - 2 * s);
      out.push({ x: a.x + (b.x - a.x) * bend, y: (1 - s) ** 3 * a.y + 1.5 * s * (1 - s) * (a.y + b.y) + s ** 3 * b.y });
    }
  }
  return out;
}

/** The arrow at a point of the picture, the nearest within `reach`; null: none, or a box is there. */
export function arrowAt({ boxes }, arrows, { x, y }, reach) {
  if (boxes.some((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h)) return null;
  let best = null, least = reach;
  for (const l of arrows) {
    l.track ??= along(l);
    for (let i = 1; i < l.track.length; i++) {
      const a = l.track[i - 1], b = l.track[i], dx = b.x - a.x, dy = b.y - a.y;
      const s = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1)));
      const far = Math.hypot(x - a.x - s * dx, y - a.y - s * dy);
      if (far < least) { least = far; best = l; }
    }
  }
  return best;
}

/** An arrow as two paths, its line and its head. In percent of the picture's size: paths are drawn
 *  in screen pixels, which don't follow the zoom as the boxes do. `zoom` is for the line width; `scale` is how much smaller the picture is drawn. */
export function arrowPaths({ points }, { w, h }, { width, dashed, zoom, scale }) {
  const at = (x, y) => [`${(x / w) * 100}%`, `${(y / h) * 100}%`];
  const last = points.length - 1, tip = points[last], dir = tip.y >= points[last - 1].y ? 1 : -1;
  const line = PathBuilder.stroke(width * zoom * scale), stops = [...points.slice(0, last), { x: tip.x, y: tip.y - dir * (HEAD - 1) }];
  line.move_to(...at(stops[0].x, stops[0].y));
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1], b = stops[i], mid = (a.y + b.y) / 2;
    line.cubic_bezier_to(...at(b.x, b.y), ...at(a.x, mid), ...at(b.x, mid));
  }
  if (dashed) line.dash_array([5 * zoom * scale, 4 * zoom * scale]);
  const head = PathBuilder.fill().move_to(...at(tip.x, tip.y)).line_to(...at(tip.x - 4, tip.y - dir * HEAD))
    .line_to(...at(tip.x + 4, tip.y - dir * HEAD)).close();
  return [line.build(), head.build()];
}

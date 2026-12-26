// Where the boxes and arrows of the dependency graph go: packages in columns, users left of what
// they use (dagre), so an arrow pointing back is part of a loop. Sizes are in px at zoom 1.
import { PathBuilder } from "gpui-kit";
import dagre from "./vendor/dagre.js";

const MARGIN = 12, HEAD = 8;
// JetBrains Mono's characters are 0.6 × the font size wide; a little more, for other fonts.
const CHAR = 0.62;
export const NAME = 12, PARENT = 10.5;

/** A package as its box shows it: the last part of its name, and above it what comes before. */
export function label(name) {
  const at = name.lastIndexOf(".");
  return { parent: at < 0 ? "" : name.slice(0, at), last: name.slice(at + 1) };
}

/** edges: [{ id, from, to, uses }] → { w, h, nodes: [{ name, x, y, w, h }], edges: [{ ...edge,
 *  points, label: { x, y, w, h } }] }; boxes and labels by their top left corner. */
export function layoutGraph(edges) {
  const g = new dagre.graphlib.Graph({ multigraph: true });
  g.setGraph({ rankdir: "LR", nodesep: 16, edgesep: 14, ranksep: 48, marginx: MARGIN, marginy: MARGIN });
  g.setDefaultEdgeLabel(() => ({}));
  for (const name of new Set(edges.flatMap((e) => [e.from, e.to]))) {
    const { parent, last } = label(name);
    g.setNode(name, { width: Math.ceil(Math.max(last.length * NAME, parent.length * PARENT) * CHAR) + 24, height: 38 });
  }
  for (const e of edges) g.setEdge(e.from, e.to, { width: String(e.uses.length).length * 7 + 14, height: 18, labelpos: "c" }, e.id);
  dagre.layout(g);
  const corner = (b) => ({ x: b.x - b.width / 2, y: b.y - b.height / 2, w: b.width, h: b.height });
  return {
    w: Math.ceil(g.graph().width), h: Math.ceil(g.graph().height),
    nodes: g.nodes().map((name) => ({ name, ...corner(g.node(name)) })),
    edges: edges.map((e) => {
      const at = g.edge(e.from, e.to, e.id);
      return { ...e, points: ends(at.points, g.node(e.from), g.node(e.to)), label: corner(at) };
    }),
  };
}

/** The points with both ends on the boxes' left or right sides: arrows leave and arrive sideways. */
function ends(points, from, to) {
  const out = points.map((p) => ({ x: p.x, y: p.y })), forward = to.x >= from.x ? 1 : -1;
  const side = (p, box, dir) => {
    p.x = box.x + dir * box.width / 2;
    p.y = Math.max(box.y - box.height / 2 + 7, Math.min(box.y + box.height / 2 - 7, p.y));
  };
  side(out[0], from, forward);
  side(out[out.length - 1], to, -forward);
  return out;
}

/** An arrow as two paths, its line and its head. In percent of the graph's size: paths are drawn
 *  in screen pixels, which don't follow the zoom as the boxes do. `zoom` is for the line width. */
export function arrowPaths({ points }, { w, h }, { width, dashed, zoom }) {
  const at = (x, y) => [`${(x / w) * 100}%`, `${(y / h) * 100}%`];
  const last = points.length - 1, tip = points[last], dir = tip.x >= points[last - 1].x ? 1 : -1;
  const line = PathBuilder.stroke(width * zoom), stops = [...points.slice(0, last), { x: tip.x - dir * (HEAD - 1), y: tip.y }];
  line.move_to(...at(stops[0].x, stops[0].y));
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1], b = stops[i], mid = (a.x + b.x) / 2;
    line.cubic_bezier_to(...at(b.x, b.y), ...at(mid, a.y), ...at(mid, b.y));
  }
  if (dashed) line.dash_array([5 * zoom, 4 * zoom]);
  const head = PathBuilder.fill().move_to(...at(tip.x, tip.y)).line_to(...at(tip.x - dir * HEAD, tip.y - 4.5))
    .line_to(...at(tip.x - dir * HEAD, tip.y + 4.5)).close();
  return [line.build(), head.build()];
}

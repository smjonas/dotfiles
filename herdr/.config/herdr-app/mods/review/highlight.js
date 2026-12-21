// Syntax colors for the diff, from Prism (vendor/prism.js). Each side of a hunk (the old lines, the
// new ones) is tokenized as one text, so a comment spanning lines is colored on all of them. A row
// keeps a color group per character in `r.hl`; a chunk draws one text layer per group.
import Prism from "./vendor/prism.js";

const LANGS = {
  java: "java", kt: "kotlin", kts: "kotlin", groovy: "groovy", gradle: "groovy",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript", mts: "typescript",
  json: "json", yml: "yaml", yaml: "yaml", sql: "sql", xml: "markup", html: "markup", svg: "markup",
  css: "css", py: "python", sh: "bash", bash: "bash", zsh: "bash",
};

const KEYWORD = 1, STRING = 2, COMMENT = 3, NUMBER = 4, FUNCTION = 5, TYPE = 6, ANNOTATION = 7, TAG = 8;
const GROUPS = {
  keyword: KEYWORD, boolean: KEYWORD, builtin: KEYWORD, important: KEYWORD, atrule: KEYWORD, null: KEYWORD,
  string: STRING, char: STRING, regex: STRING, "template-string": STRING, "attr-value": STRING, url: STRING,
  comment: COMMENT, prolog: COMMENT, doctype: COMMENT, cdata: COMMENT,
  number: NUMBER, constant: NUMBER,
  function: FUNCTION, property: FUNCTION, key: FUNCTION,
  "class-name": TYPE,
  annotation: ANNOTATION, decorator: ANNOTATION,
  tag: TAG, "attr-name": TAG,
};

/** The text color of each group (0: plain text). */
export function syntaxColors(t) {
  return [t.foreground, t.ansi5, t.ansi2, t.muted, t.ansi3, t.ansi4, t.ansi6, t.ansi3, t.ansi1];
}

const groupOf = (token) => GROUPS[token.type] ?? (Array.isArray(token.alias) ? GROUPS[token.alias[0]] : GROUPS[token.alias]);

function fill(tokens, codes, at, inherited) {
  for (const token of tokens) {
    if (typeof token === "string") { codes.fill(inherited, at, at + token.length); at += token.length; continue; }
    const group = groupOf(token) ?? inherited;
    if (typeof token.content === "string") { codes.fill(group, at, at + token.content.length); at += token.content.length; }
    else at = fill(Array.isArray(token.content) ? token.content : [token.content], codes, at, group);
  }
  return at;
}

function colorSide(rows, grammar) {
  if (!rows.length) return;
  const text = rows.map((r) => r.text).join("\n"), codes = new Uint8Array(text.length);
  fill(Prism.tokenize(text, grammar), codes, 0, 0);
  let at = 0;
  for (const r of rows) { r.hl = codes.subarray(at, at + r.text.length); at += r.text.length + 1; }
}

const grammarOf = (file) => Prism.languages[LANGS[file.path.split(".").pop().toLowerCase()]];
const now = () => (globalThis.performance?.now ? performance.now() : Date.now());
// Prism takes about 30 µs a line: a long hunk is colored in blocks, cut at a blank line.
const BLOCK = 150;

/** Colors a diff's files a hunk at a time, within a time budget per step, so a big diff draws
 *  at once and gets its colors over the next few frames. */
export class Colorer {
  constructor() { this.queue = []; }

  start(base, files) {
    this.base = base; this.files = files;
    this.queue = files.filter((f) => grammarOf(f)).map((file) => ({ file, k: file.row + 1 }));
  }

  /** Colors the file again from its start: its rows changed (lines shown above a hunk). */
  again(file) {
    if (!grammarOf(file)) return;
    this.queue = this.queue.filter((q) => q.file !== file);
    this.queue.unshift({ file, k: file.row + 1 });
  }

  /** Colors for up to `budget` ms; returns the paths of the files that got colors. */
  step(budget) {
    const until = now() + budget, touched = new Set(), base = this.base;
    while (this.queue.length && now() < until) {
      const q = this.queue[0], grammar = grammarOf(q.file);
      const end = this.files[this.files.indexOf(q.file) + 1]?.row ?? base.length;
      let k = Math.max(q.k, q.file.row + 1);
      while (k < end && !"+- ".includes(base[k].kind || "x")) k++;
      const hunk = [];
      for (; k < end && "+- ".includes(base[k].kind || "x"); k++) {
        if (hunk.length >= BLOCK && !base[k].text.trim()) break;
        hunk.push(base[k]);
      }
      colorSide(hunk.filter((r) => r.kind !== "+"), grammar);
      colorSide(hunk.filter((r) => r.kind !== "-"), grammar);
      if (hunk.length) touched.add(q.file.path);
      q.k = k;
      if (k >= end) this.queue.shift();
    }
    return [...touched];
  }
}

/** One text per color group for the given lines ({ text, hl, start, at } as in a chunk's Markdown):
 *  each line keeps that group's characters, the rest are spaces. Groups without characters are
 *  null. The characters in `picked` (a range of the Markdown) form one more group, the last. */
export function colorLayers(lines, picked) {
  const layers = new Array(TAG + 2).fill(null);
  lines.forEach(({ text, hl, start, at }, n) => {
    for (let i = 0; i < text.length; i++) {
      const g = picked && start + at[i + 1] > picked.start && start + at[i] < picked.end ? TAG + 1 : hl?.[i] ?? 0, ch = text[i];
      if (ch === " " || (ch >= "\udc00" && ch <= "\udfff")) continue;
      const layer = (layers[g] ??= new Array(lines.length).fill(""));
      layer[n] = layer[n].padEnd(i) + (ch >= "\ud800" && ch <= "\udbff" ? text.slice(i, i + 2) : ch);
    }
  });
  return layers.map((l) => l && l.join("\n"));
}

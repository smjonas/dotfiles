// The review comments: .review/comments.md in the repo's main checkout, read and written only
// through the review-comments skill's CLI (comments.py), which Claude uses too.
import { exec, home } from "herdr";

const script = () => `${home()}/.claude/skills/review-comments/comments.py`;

/** Runs comments.py in the checkout (it works on the branch checked out there). */
export async function cli(args, where) {
  const r = await exec("python3", [script(), ...args], { cwd: where.cwd, on: where.on, timeout: 30000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `comments.py ${args[0]} failed`);
  return r.stdout;
}

/** Every comment on the checkout's branch: { branch, file, entries } (see comments.py list --json). */
export async function listComments(where) {
  return JSON.parse(await cli(["list", "--json"], where));
}

export const KINDS = { change: "Change request", question: "Question" };

/** Where a comment's quoted code is in `text` now: the number of its last line, or null. */
export function findCode(text, code) {
  const want = code.split("\n").map((l) => l.trim());
  if (!want.join("")) return null;
  const lines = text.split("\n").map((l) => l.trim());
  for (let i = 0; i + want.length <= lines.length; i++) {
    let same = true;
    for (let j = 0; j < want.length && same; j++) same = lines[i + j] === want[j];
    if (same) return i + want.length;
  }
  return null;
}

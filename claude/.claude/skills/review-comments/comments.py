#!/usr/bin/env python3
"""Review comments on a branch, kept in .review/comments.md in the repo's main checkout.

Each entry records the code it is about, the branch, and a status: open, resolved
(change made) or answered (question answered). Run from inside the checkout: every
command works on the branch checked out there. Paths are relative to the repo top.

  comments.py list                                   open entries, as text (for the skill)
  comments.py list --json                            every entry, any status, as JSON
  comments.py add <change|question> <path> <lines> [--commit SHA] <text>
                                                     new open entry; lines: 12 or 12-15, or - for the
                                                     whole file; path - for the branch as a whole
  comments.py reply <id> <status> <text> [--by NAME] add a reply (default by Claude), set the status
  comments.py status <id> <status>                   set the status only
  comments.py edit <id> [--kind K] <text>            replace an open entry's comment (not its replies)
  comments.py delete <id>                            remove an entry with its replies
"""
import argparse
import json
import os
import re
import subprocess
import sys

STATUSES = ("open", "resolved", "answered")
KINDS = ("change", "question")
HEADER = re.compile(
    r"^## #(?P<id>\d+) (?P<kind>change|question) · (?P<path>.+?)(?::(?P<lines>\d+(?:-\d+)?))?"
    r"(?: @ (?P<commit>[0-9a-f]+))? · (?P<branch>\S+) · (?P<status>\w+)\s*$"
)
# A comment on the branch as a whole has this instead of a path
GENERAL = "(branch)"
# The highest id ever given, so a deleted entry's id is never given again
LAST_ID = re.compile(r"^<!-- last id: (\d+) -->$")
REPLY = re.compile(r"^\*\*(?P<by>[^*]+):\*\* ?(?P<text>.*)$")
FILE_HEADER = """# Review comments

Written in the review panel, processed by Claude with /review-comments.
Each entry is `open` until Claude sets it to `resolved` (change made) or `answered` (question)."""
FENCES = {"kt": "kotlin", "ts": "typescript", "js": "javascript", "py": "python", "yml": "yaml", "sh": "bash", "md": "markdown"}


class Failure(Exception):
    pass


def fail(message):
    raise Failure(message)


def git(*args):
    res = subprocess.run(["git", *args], capture_output=True, text=True)
    if res.returncode != 0:
        fail(f"git {' '.join(args)} failed: {res.stderr.strip()}")
    return res.stdout


def current_branch():
    branch = git("branch", "--show-current").strip()
    if not branch:
        fail("Detached HEAD: check out the branch whose comments to handle.")
    return branch


def comments_file():
    common_dir = git("rev-parse", "--path-format=absolute", "--git-common-dir").strip()
    return os.path.join(os.path.dirname(os.path.realpath(common_dir)), ".review", "comments.md")


def entries(lines):
    """(header match, index of the header line, index after the entry) per entry."""
    starts = [i for i, line in enumerate(lines) if line.startswith("## #")]
    result = []
    for n, start in enumerate(starts):
        end = starts[n + 1] if n + 1 < len(starts) else len(lines)
        m = HEADER.match(lines[start])
        if m:
            result.append((m, start, end))
        else:
            print(f"WARNING: unparseable header, skipped: {lines[start]}", file=sys.stderr)
    return result


def read_lines(path):
    with open(path) as f:
        return f.read().split("\n")


def write_lines(path, lines):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        f.write("\n".join(lines))
    os.replace(tmp, path)


def existing_lines():
    path = comments_file()
    if not os.path.isfile(path):
        fail(f"No comments file at {path}.")
    # Other writers may change the file at any time: read right before writing
    return path, read_lines(path)


def own_entry(lines, entry_id, branch):
    for m, start, end in entries(lines):
        if m["id"] == entry_id:
            if m["branch"] != branch:
                fail(f"#{entry_id} is about branch {m['branch']}, not {branch}.")
            return m, start, end
    fail(f"No entry #{entry_id}.")


def with_status(lines, m, start, status):
    if status not in STATUSES:
        fail(f"Status must be one of {', '.join(STATUSES)}, not {status!r}.")
    lines[start] = lines[start][: m.start("status")] + status


def parse_body(body):
    """The quoted code, the comment and the replies of an entry's lines below its header."""
    i = 0
    while i < len(body) and not body[i].strip():
        i += 1
    code = []
    if i < len(body) and body[i].startswith("```"):
        i += 1
        while i < len(body) and not body[i].startswith("```"):
            code.append(body[i])
            i += 1
        i += 1
    comment, replies = [], []
    for line in body[i:]:
        r = REPLY.match(line)
        if r:
            replies.append({"by": r["by"], "text": [r["text"]]})
        else:
            (replies[-1]["text"] if replies else comment).append(line)
    for r in replies:
        r["text"] = "\n".join(r["text"]).strip()
    return "\n".join(code), "\n".join(comment).strip(), replies


def cmd_list(as_json):
    branch, path = current_branch(), comments_file()
    lines = read_lines(path) if os.path.isfile(path) else []
    own, skipped = [], {}
    for m, start, end in entries(lines):
        if m["branch"] == branch:
            own.append((m, lines[start + 1:end]))
        elif m["status"] == "open":
            skipped[m["branch"]] = skipped.get(m["branch"], 0) + 1

    if as_json:
        result = []
        for m, body in own:
            code, comment, replies = parse_body(body)
            first, _, last = (m["lines"] or "").partition("-")
            result.append({
                "id": int(m["id"]), "kind": m["kind"], "status": m["status"], "branch": m["branch"],
                "path": None if m["path"] == GENERAL else m["path"],
                "first": int(first) if first else None, "last": int(last or first) if first else None, "commit": m["commit"],
                "code": code, "comment": comment, "replies": replies,
            })
        print(json.dumps({"branch": branch, "file": path, "entries": result}, ensure_ascii=False, indent=1))
        return

    if not lines:
        print(f"No review comments yet ({path} doesn't exist).")
        return
    own = [(m, body) for m, body in own if m["status"] == "open"]
    others = ", ".join(f"{n} on {b}" for b, n in sorted(skipped.items()))
    print(f"{len(own)} open review comment(s) on branch {branch}" + (f" (left out: {others})" if others else "") + ".")
    for m, body in own:
        at = f" @ {m['commit']}" if m["commit"] else ""
        where = "the branch as a whole" if m["path"] == GENERAL else f"{m['path']}:{m['lines']}" if m["lines"] else f"{m['path']} (the whole file)"
        print(f"\n===== #{m['id']} {m['kind']} · {where}{at}")
        print("\n".join(body).strip())


def quoted_code(path, first, last, commit):
    top = git("rev-parse", "--show-toplevel").strip()
    if commit:
        text = git("show", f"{commit}:{path}")
    else:
        try:
            with open(os.path.join(top, path)) as f:
                text = f.read()
        except OSError as e:
            fail(f"Cannot read {path}: {e.strerror}.")
    lines = text.removesuffix("\n").split("\n")
    if last > len(lines):
        fail(f"{path} has only {len(lines)} lines, not {last}.")
    return lines[first - 1:last]


def cmd_add(kind, path, line_range, commit, text):
    if kind not in KINDS:
        fail(f"Kind must be one of {', '.join(KINDS)}, not {kind!r}.")
    general, whole = path == "-", line_range == "-"
    m = re.fullmatch(r"(\d+)(?:-(\d+))?", line_range)
    first, last = (int(m[1]), int(m[2] or m[1])) if m else (0, 0)
    if not (general or whole) and (first < 1 or last < first):
        fail(f"Lines must look like 12 or 12-15 (or - for the whole file), not {line_range!r}.")
    text = text.strip()
    if not text:
        fail("The comment is empty.")
    branch, file = current_branch(), comments_file()
    if commit:
        try:
            commit = git("rev-parse", "--verify", "--quiet", f"{commit}^{{commit}}").strip()[:10]
        except Failure:
            fail(f"Unknown commit {commit!r}.")
    if general:
        path, commit = GENERAL, None
    code = None if general or whole else quoted_code(path, first, last, commit)
    ext = os.path.splitext(path)[1].lstrip(".")

    os.makedirs(os.path.dirname(file), exist_ok=True)
    ignore = os.path.join(os.path.dirname(file), ".gitignore")
    if not os.path.isfile(ignore):
        with open(ignore, "w") as f:
            f.write("*\n")
    lines = read_lines(file) if os.path.isfile(file) else FILE_HEADER.split("\n")
    marker = next((i for i, line in enumerate(lines) if LAST_ID.match(line)), None)
    last_id = int(LAST_ID.match(lines[marker])[1]) if marker is not None else 0
    entry_id = max([last_id, *(int(m["id"]) for m, _, _ in entries(lines))]) + 1
    if marker is None:
        lines.insert(1, f"<!-- last id: {entry_id} -->")
    else:
        lines[marker] = f"<!-- last id: {entry_id} -->"
    while lines and not lines[-1].strip():
        lines.pop()
    at = f" @ {commit}" if commit else ""
    lines_text = "" if general or whole else ":" + (str(first) if first == last else f"{first}-{last}")
    quote = [] if code is None else ["```" + FENCES.get(ext, ext), *code, "```", ""]
    lines += ["", f"## #{entry_id} {kind} · {path}{lines_text}{at} · {branch} · open", "", *quote, *text.split("\n"), ""]
    write_lines(file, lines)
    print(json.dumps({"id": entry_id}))


def cmd_reply(entry_id, status, text, by):
    text, by = text.strip(), by.strip()
    if not text:
        fail("The reply text is empty.")
    if not by or "*" in by or "\n" in by:
        fail(f"Invalid author name {by!r}.")
    branch = current_branch()
    path, lines = existing_lines()
    m, start, end = own_entry(lines, entry_id, branch)
    with_status(lines, m, start, status)
    while end > start + 1 and lines[end - 1].strip() == "":
        end -= 1
    rest = lines[end:]
    while rest and rest[0].strip() == "":
        rest = rest[1:]
    new = lines[:end] + ["", f"**{by}:** {text}"] + ([""] + rest if rest else [""])
    write_lines(path, new)
    print(f"#{entry_id} is now {status}.")


def cmd_status(entry_id, status):
    branch = current_branch()
    path, lines = existing_lines()
    m, start, _ = own_entry(lines, entry_id, branch)
    with_status(lines, m, start, status)
    write_lines(path, lines)
    print(f"#{entry_id} is now {status}.")


def cmd_edit(entry_id, kind, text):
    text = text.strip()
    if not text:
        fail("The comment is empty.")
    if kind and kind not in KINDS:
        fail(f"Kind must be one of {', '.join(KINDS)}, not {kind!r}.")
    branch = current_branch()
    path, lines = existing_lines()
    m, start, end = own_entry(lines, entry_id, branch)
    if m["status"] != "open":
        fail(f"#{entry_id} is {m['status']}: only open comments can be edited.")
    # The comment runs from after the quoted code to the first reply (or the entry's end)
    i = start + 1
    while i < end and not lines[i].strip():
        i += 1
    if i < end and lines[i].startswith("```"):
        i += 1
        while i < end and not lines[i].startswith("```"):
            i += 1
        i += 1
    j = i
    while j < end and not REPLY.match(lines[j]):
        j += 1
    header = lines[start]
    if kind:
        header = header[: m.start("kind")] + kind + header[m.end("kind"):]
    lines = lines[:start] + [header] + lines[start + 1:i] + ["", *text.split("\n"), ""] + lines[j:]
    write_lines(path, lines)
    print(f"#{entry_id} is edited.")


def cmd_delete(entry_id):
    branch = current_branch()
    path, lines = existing_lines()
    _, start, end = own_entry(lines, entry_id, branch)
    while start > 0 and not lines[start - 1].strip():
        start -= 1
    write_lines(path, lines[:start] + ([""] + lines[end:] if end < len(lines) else [""]))
    print(f"#{entry_id} is deleted.")


def parser():
    p = argparse.ArgumentParser(prog="comments.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="command", required=True)
    s = sub.add_parser("list")
    s.add_argument("--json", action="store_true")
    s = sub.add_parser("add")
    s.add_argument("kind")
    s.add_argument("path")
    s.add_argument("lines")
    s.add_argument("--commit")
    s.add_argument("text")
    s = sub.add_parser("reply")
    s.add_argument("id")
    s.add_argument("status")
    s.add_argument("text")
    s.add_argument("--by", default="Claude")
    s = sub.add_parser("status")
    s.add_argument("id")
    s.add_argument("status")
    s = sub.add_parser("delete")
    s.add_argument("id")
    s = sub.add_parser("edit")
    s.add_argument("id")
    s.add_argument("--kind")
    s.add_argument("text")
    return p


def main():
    args = parser().parse_args()
    try:
        if args.command == "list":
            cmd_list(args.json)
        elif args.command == "add":
            cmd_add(args.kind, args.path, args.lines, args.commit, args.text)
        elif args.command == "reply":
            cmd_reply(args.id.lstrip("#"), args.status, args.text, args.by)
        elif args.command == "delete":
            cmd_delete(args.id.lstrip("#"))
        elif args.command == "edit":
            cmd_edit(args.id.lstrip("#"), args.kind, args.text)
        else:
            cmd_status(args.id.lstrip("#"), args.status)
    except Failure as e:
        if args.command == "list" and not args.json:
            # The skill runs `list` when it loads, and a non-zero exit would abort it
            # before Claude sees why: report the problem as the output instead
            print(e)
            return
        print(e, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()

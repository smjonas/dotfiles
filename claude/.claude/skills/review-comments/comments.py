#!/usr/bin/env python3
"""Read and answer the review comments written in Neovim (claude_review.lua).

The comments live in .review/comments.md in the repo's main checkout. Each entry
records the branch it is about and a status: open, resolved (change made) or
answered (question answered).

  comments.py list                          open entries for the branch checked out here
  comments.py reply <id> <status> <text>    add a Claude reply and set the status

Run from inside the checkout. Paths in entries are relative to the repo top.
"""
import os
import re
import subprocess
import sys

STATUSES = ("open", "resolved", "answered")
HEADER = re.compile(
    r"^## #(?P<id>\d+) (?P<kind>change|question) · (?P<path>.+?):(?P<lines>\d+(?:-\d+)?)"
    r"(?: @ (?P<commit>[0-9a-f]+))? · (?P<branch>\S+) · (?P<status>\w+)\s*$"
)


class Failure(Exception):
    pass


def fail(message):
    raise Failure(message)


def git(*args):
    res = subprocess.run(["git", *args], capture_output=True, text=True)
    if res.returncode != 0:
        fail(f"git {' '.join(args)} failed: {res.stderr.strip()}")
    return res.stdout.strip()


def current_branch():
    branch = git("branch", "--show-current")
    if not branch:
        fail("Detached HEAD: check out the branch whose comments to handle.")
    return branch


def comments_file():
    common_dir = git("rev-parse", "--path-format=absolute", "--git-common-dir")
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


def list_open():
    branch, path = current_branch(), comments_file()
    if not os.path.isfile(path):
        print(f"No review comments yet ({path} doesn't exist).")
        return
    lines = read_lines(path)
    own, skipped = [], {}
    for m, start, end in entries(lines):
        if m["status"] != "open":
            continue
        if m["branch"] == branch:
            own.append((m, lines[start + 1:end]))
        else:
            skipped[m["branch"]] = skipped.get(m["branch"], 0) + 1

    others = ", ".join(f"{n} on {b}" for b, n in sorted(skipped.items()))
    print(f"{len(own)} open review comment(s) on branch {branch}" + (f" (left out: {others})" if others else "") + ".")
    for m, body in own:
        at = f" @ {m['commit']}" if m["commit"] else ""
        print(f"\n===== #{m['id']} {m['kind']} · {m['path']}:{m['lines']}{at}")
        print("\n".join(body).strip())


def reply(entry_id, status, text):
    if status not in STATUSES:
        fail(f"Status must be one of {', '.join(STATUSES)}, not {status!r}.")
    text = text.strip()
    if not text:
        fail("The reply text is empty.")
    branch, path = current_branch(), comments_file()
    if not os.path.isfile(path):
        fail(f"No comments file at {path}.")
    # Neovim may append entries at any time: read right before writing
    lines = read_lines(path)
    for m, start, end in entries(lines):
        if m["id"] != entry_id:
            continue
        if m["branch"] != branch:
            fail(f"#{entry_id} is about branch {m['branch']}, not {branch}.")
        while end > start + 1 and lines[end - 1].strip() == "":
            end -= 1
        header = lines[start][: m.start("status")] + status
        new = lines[:start] + [header] + lines[start + 1:end] + ["", f"**Claude:** {text}"]
        rest = lines[end:]
        while rest and rest[0].strip() == "":
            rest = rest[1:]
        new += ([""] + rest) if rest else [""]
        write_lines(path, new)
        print(f"#{entry_id} is now {status}.")
        return
    fail(f"No entry #{entry_id} in {path}.")


def main():
    args = sys.argv[1:]
    try:
        if args == ["list"]:
            list_open()
        elif len(args) == 4 and args[0] == "reply":
            reply(args[1].lstrip("#"), args[2], args[3])
        else:
            fail(__doc__)
    except Failure as e:
        if args == ["list"]:
            # The skill runs `list` when it loads, and a non-zero exit would abort it
            # before Claude sees why: report the problem as the output instead
            print(e)
            return
        print(e, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()

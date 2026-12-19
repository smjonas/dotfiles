#!/usr/bin/env python3
"""Print the open review comments that belong to the current checkout.

The comments live in .review/comments.md in the repo's main checkout (Neovim's
claude_review.lua writes them). Entry paths are relative to the main checkout, so
code in a worktree has paths like .claude/worktrees/<name>/... (absolute paths for
worktrees outside the main checkout). An entry belongs to the checkout (main or
worktree) whose folder contains its file; the innermost one wins.

Usage: open_comments.py [path to comments.md]   (run from inside the checkout)
"""
import os
import re
import subprocess
import sys

HEADER = re.compile(
    r"^## #(?P<id>\d+) (?P<kind>change|question) · (?P<path>.+?):(?P<lines>\d+(?:-\d+)?)"
    r"(?: @ (?P<commit>[0-9a-f]+))? · (?P<status>\w+)\s*$"
)


def git(*args):
    return subprocess.run(["git", *args], capture_output=True, text=True, check=True).stdout.strip()


def checkouts():
    """Toplevel folders of the main checkout and all its worktrees."""
    return [line[len("worktree "):] for line in git("worktree", "list", "--porcelain").splitlines()
            if line.startswith("worktree ")]


def owner(path, folders, main_checkout):
    inside = [f for f in folders if path == f or path.startswith(f.rstrip("/") + "/")]
    found = max(inside, key=len) if inside else None
    # A file under .claude/worktrees/ whose worktree is gone isn't the main checkout's
    if found == main_checkout and os.path.relpath(path, main_checkout).startswith(".claude/worktrees/"):
        return None
    return found


def entries(lines):
    """(header match, entry lines) for each entry, in file order."""
    result, current = [], None
    for line in lines:
        m = HEADER.match(line)
        if m:
            current = (m, [line])
            result.append(current)
        elif line.startswith("## #"):
            current = None  # a header this script can't parse: not an entry it handles
            print(f"WARNING: unparseable header, skipped: {line}")
        elif current:
            current[1].append(line)
    return result


def main():
    here = os.path.realpath(git("rev-parse", "--show-toplevel"))
    main_checkout = os.path.dirname(os.path.realpath(git("rev-parse", "--path-format=absolute", "--git-common-dir")))
    path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(main_checkout, ".review", "comments.md")
    if not os.path.isfile(path):
        print(f"No comments file at {path}")
        return
    folders = [os.path.realpath(f) for f in checkouts()]

    own, skipped = [], {}
    with open(path) as f:
        for m, body in entries(f.read().splitlines()):
            if m["status"] != "open":
                continue
            file = os.path.normpath(os.path.join(main_checkout, m["path"]))
            where = owner(file, folders, main_checkout)
            if where == here:
                own.append((m, body, os.path.relpath(file, here)))
            else:
                key = os.path.relpath(where, main_checkout) if where else "no checkout (deleted worktree?)"
                skipped[key] = skipped.get(key, 0) + 1

    print(f"Comments file: {path}")
    print(f"This checkout: {here}")
    print(f"Open entries for this checkout: {len(own)}")
    for key, n in sorted(skipped.items()):
        print(f"Skipped open entries for {key}: {n}")
    for m, body, rel in own:
        print()
        print(f"===== #{m['id']} {m['kind']} · file in this checkout: {rel}:{m['lines']}"
              + (f" @ {m['commit']}" if m["commit"] else ""))
        print("\n".join(body).rstrip())


if __name__ == "__main__":
    main()

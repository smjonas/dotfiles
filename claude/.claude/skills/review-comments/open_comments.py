#!/usr/bin/env python3
"""Print the open review comments on the branch checked out here.

The comments live in .review/comments.md in the repo's main checkout (Neovim's
claude_review.lua writes them, also from worktrees). Each entry records the branch
it is about; this lists the open entries whose branch is checked out in the
current folder. Paths in entries are relative to the repo top.

Usage: open_comments.py [path to comments.md]   (run from inside the checkout)
"""
import os
import re
import subprocess
import sys

HEADER = re.compile(
    r"^## #(?P<id>\d+) (?P<kind>change|question) · (?P<path>.+?):(?P<lines>\d+(?:-\d+)?)"
    r"(?: @ (?P<commit>[0-9a-f]+))? · (?P<branch>\S+) · (?P<status>\w+)\s*$"
)


def git(*args):
    return subprocess.run(["git", *args], capture_output=True, text=True, check=True).stdout.strip()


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
            print(f"WARNING: unparseable header (no branch recorded?), skipped: {line}")
        elif current:
            current[1].append(line)
    return result


def main():
    branch = git("branch", "--show-current")
    if not branch:
        sys.exit("Detached HEAD: check out the branch whose comments to handle.")
    main_checkout = os.path.dirname(os.path.realpath(git("rev-parse", "--path-format=absolute", "--git-common-dir")))
    path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(main_checkout, ".review", "comments.md")
    if not os.path.isfile(path):
        print(f"No comments file at {path}")
        return

    own, skipped = [], {}
    with open(path) as f:
        for m, body in entries(f.read().splitlines()):
            if m["status"] != "open":
                continue
            if m["branch"] == branch:
                own.append(body)
            else:
                skipped[m["branch"]] = skipped.get(m["branch"], 0) + 1

    print(f"Comments file: {path}")
    print(f"Branch: {branch}")
    print(f"Open entries for this branch: {len(own)}")
    for other, n in sorted(skipped.items()):
        print(f"Skipped open entries for branch {other}: {n}")
    for body in own:
        print()
        print("\n".join(body).rstrip())


if __name__ == "__main__":
    main()

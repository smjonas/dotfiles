# Review mod

Jonas's own herdr mod: a GitLab-style review of a branch's commits, with line comments that a Claude session works through via `/review-comments`. Edit it freely (it's not a shipped mod).

**Before changing anything, load the herdr skill: run `herdr-app --skill` and follow it.** It covers driving the window, testing mods and the rules for the person's display. The herdr API is in `../../AGENTS.md` and the `.d.ts` files; read the relevant parts before using an API you haven't seen here.

- `main.js`: the small "Review changes" dialog (finds the repo, opens the tab) and the tab itself: commits, files, diff, sending to Claude.
- `parts.js`: nested views of the diff: `Chunk` (diff lines), `Thread` (a comment), `Composer` (new comment).
- `highlight.js`: syntax colors from Prism (`vendor/prism.js`, a bundle of prismjs core and a few languages). The tab colors a few hunks per timer tick; a `Chunk` draws one text layer per color over its selectable text, which draws no text of its own.
- `deps.js`: the line above the diff on what the shown commits change in the project's structure, and the panel under it: the modules before and after (one picture if they're the same), and a list of what the picture can't show. `map.js` decides what's in the picture and places it with dagre (`vendor/dagre.js`). `paint_path` draws in screen pixels, not zoomed ones: give it percentages. The data is the "tree" of `deps --json` (`~/dotfiles/deps`). A package tree and a package graph came before this; Jonas found neither useful.
- `comments.js` wraps `~/.claude/skills/review-comments/comments.py`, which is the only code that reads or writes `.review/comments.md`. If you change that file's format, update `comments.py`, its `list --json`, the panel, and that skill's `SKILL.md` together.
- State kept between runs: `~/.config/herdr-app/data/review-*.json`. Errors and slow redraws: `data/review.log`.

## Gotchas (each cost a bug)

- Only the tab's own `cx` may rebuild or create parts (`now(cx)`, `rebuild`). From a part's handler, call `invalidate()` and let the tab's 50 ms timer redraw. Async work asked for there goes through the tab's `later(fn)`, which its timer starts: the part may be released, and work it started (its `cx.spawn`, a plain promise's pending calls, or `cx.spawn(…, { owner: tab })`, which didn't run at all) ends or stalls with it, leaving `busy` or `loading` set for good.
- A missing data file reads as `null`: use `JSON.parse(t) ?? {}`.
- Text boxes must go through `draftState` / `trackTyping`, so single-key shortcuts stay off while someone types. Ctrl+Enter in a textarea arrives as its `"submit"` event.
- Popovers (send picker, shortcut list) are the root's last children, so they draw over the diff.
- `TextView` needs `.line_height("<n>px")` (a bare number is a multiplier). Markdown drops leading spaces: build code lines with `mdLine`.
- `svg` is imported from `gpui-kit`.

## Checking a change

From `~/.config/herdr-app/mods`, run `herdr-app check review`, then `herdr-app status` (its `errors` should be empty). Screenshots cost a lot of tokens: batch your changes first, then take one shot.
Avoid full-screen / high resolution screenshots.
1. Open a test tab with `herdr-app do tab.new '{"mod":"review","focus":false,"props":{"folder":…,"branch":…}}'`.
2. `tab.select` it, run `herdr-app shot`, then select the person's tab again.
3. Crop the image to the area you changed, and close the test tab.

Typing speed: a tab opened with `"bench": "typing"` in its props benchmarks a comment box once it is selected (see `bench.js`) and logs the numbers to `data/review.log`; select the person's tab again when it logs `bench done`.

Never drive the mouse or keyboard on the real display. Commit in `~/dotfiles`: a title, a short body, and the Co-Authored-By line.

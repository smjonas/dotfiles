---
name: review-comments
description: Work through the open review comments that were written in Neovim and saved to .review/comments.md.
disable-model-invocation: true
argument-hint: "[path to comments.md]"
---

The human reviews code in Neovim and saves comments to `.review/comments.md` in the repo's main checkout, also when the code is in one of its worktrees (the folder git-ignores itself). Your job: work through every `open` entry and reply in the file, so the thread stays next to the code it is about.

## The file

Each entry starts with a header line:

```
## #3 change · backend/…/OutboxMetrics.java:44-46 @ ebad9b1a69 · open
```

- `change` asks you to change the code; `question` asks only for an answer.
- The path is relative to the main checkout; for code in a worktree it starts with `.claude/worktrees/<name>/`. Line numbers refer to the commit after `@`, or to the working tree if there is no `@`. The code block under the header is the code as the human saw it: when the lines have moved since, find the code by its content.
- The text after the code block is the comment. Below it come the replies, each starting with `**Claude:**` or `**Jonas:**`.
- The status at the end of the header is `open`, `resolved` (change made) or `answered` (question answered). The human sets an entry back to `open` and adds a `**Jonas:**` reply to follow up; then their newest reply is what to act on.

## Steps

1. **List your entries.** Run `python3 <this skill's base directory>/open_comments.py [path]` from the checkout you work in (pass the argument as `path` if given). It prints the comments file and the `open` entries that belong to this checkout, with each file's path in this checkout. That list is your work: entries it skips belong to other checkouts and stay untouched.
2. **Work through every listed entry, in order.**
   - `question`: answer from the code and your context of the work. Keep the code unchanged; if the answer is "this should change", say so in the reply and leave the change to a follow-up.
   - `change`: make the change, then commit it with the project's commit conventions: one commit per entry, unless several entries ask for one change together. Run the tests that cover it when the project has them.
   - When a change request is unclear, or you think it makes the code worse, change nothing: reply with your question or reasoning and keep the entry `open`.
3. **Reply in the file.** The human may be adding entries in Neovim while you work, so re-read the file right before each edit and change it with exact, local edits, never by rewriting the whole file:
   - append `**Claude:** <reply>` as a new paragraph at the end of the entry (before the next `## #` header), with `Done in <short sha>.` in it for a change;
   - set the header's status to `resolved` or `answered`, or keep it `open` as above.
   Leave the human's comments, the code blocks and other entries as they are, and keep `.review/` out of commits.
4. **Report.** In the chat, one line per entry you touched: `#N status: what you did or answered`.

You're done when every listed entry is `resolved`, `answered`, or still `open` with a reply from you saying why. Mention the skipped count from step 1 in the report.

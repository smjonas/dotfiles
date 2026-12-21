---
name: review-comments
description: Work through the open review comments left in the review panel and saved to .review/comments.md.
disable-model-invocation: true
allowed-tools: Bash(python3 "${CLAUDE_SKILL_DIR}/comments.py" *)
---

The human reviewed the code in the review panel and left these comments on the branch checked out here (paths are relative to the repo top; `@ <commit>` means the line numbers refer to that commit, so find moved code by its content; a comment on a whole file or on the branch as a whole has no lines):

!`python3 "${CLAUDE_SKILL_DIR}/comments.py" list`

Work through every comment above, in order. A thread may already hold earlier replies; then the human's newest reply is what to act on. Tell from each comment what it asks for:

- **A change**: make it and commit it with the project's commit conventions, one commit per comment unless several ask for one change together. Run the tests that cover it when the project has them. Reply `resolved`, with `Done in <short sha>.` in the text.
- **A question or remark**: answer from the code and your context of the work, keeping the code unchanged. If the answer is "this should change", say so and leave the change to a follow-up. Reply `answered`.
- **Unclear, or you think the change makes the code worse**: change nothing; reply with your question or reasoning and keep it `open`.

Reply to each comment with:

```
python3 "${CLAUDE_SKILL_DIR}/comments.py" reply <id> <resolved|answered|open> "<reply text>"
```

You're done when every comment has a reply. Finish with one line per comment in the chat: `#<id> <status>: what you did or answered`.

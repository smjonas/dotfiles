---
name: toggle
description: Continue this session on the other side, host (claude) or claude-neocargo container (cc)
argument-hint: "[message to continue with]"
disable-model-invocation: true
---

A hook set by the `claude-neocargo` launcher normally handles `/toggle` before you see it. That you are
reading this means Claude was started without the launcher. Don't do anything; tell the user to exit and
resume through it once, after which `/toggle` works: `claude-neocargo --host --resume ${CLAUDE_SESSION_ID}`
on the host (their shell's `claude` alias), or `cc --resume ${CLAUDE_SESSION_ID}` for a container session.

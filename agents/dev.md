---
name: dev
description: "Main-thread role, not a subagent: start a session as a builder: one worktree, one PR per piece of work with `claude --agent dev -n <seat>`. Its charter is ~/.claude/charters/dev.md. Runs on Opus at high effort by design."
model: opus
effort: high
initialPrompt: "Read your charter at ~/.claude/charters/dev.md and follow its Starting section."
---

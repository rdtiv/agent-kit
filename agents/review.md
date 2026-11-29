---
name: review
description: "Main-thread role, not a subagent: start a session as the reviewer: /code-review on every PR before merge with `claude --agent review -n <seat>`. Its charter is ~/.claude/charters/review.md. Runs on Opus at high effort by design."
model: opus
effort: high
initialPrompt: "Read your charter at ~/.claude/charters/review.md and follow its Starting section."
---

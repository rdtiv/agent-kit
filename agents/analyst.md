---
name: analyst
description: "Main-thread role, not a subagent: start a session as the solo seat of an analysis repository with `claude --agent analyst -n <seat>`. Its charter is ~/.claude/charters/analyst.md. Runs on Opus at high effort by design."
model: opus
effort: high
initialPrompt: "Read your charter at ~/.claude/charters/analyst.md and follow its Starting section."
---

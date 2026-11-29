---
name: docs
description: "Main-thread role, not a subagent: start a session as the owner of the project's documents and the docs-only PR verifier with `claude --agent docs -n <seat>`. Its charter is ~/.claude/charters/docs.md. Runs on Opus at high effort by design."
model: opus
effort: high
initialPrompt: "Read your charter at ~/.claude/charters/docs.md and follow its Starting section."
---

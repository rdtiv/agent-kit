# Claude Code delegation infrastructure — machine setup prompt

> **Canonical source is the `agent-kit` repo** (your agent-kit clone):
> `git clone` + `./install.sh` is the preferred install. This file is the
> no-git fallback — paste it into a Claude Code session on the target machine
> and say *"execute this"*. Everything needed is inline. Safe to re-run;
> every step is idempotent. Note: the repo also carries
> `commands/handoff.md`, `ready.md` and `exec-briefing.md` (seats), `commands/review-pinned.md` and
> `workflows/code-review-pinned.js` (the local review gate) — if installing
> from this file, copy those from the repo when you can. Without them the
> `reproducer` agent below installs correctly but nothing invokes it: it exists
> only to serve that workflow.

**What it installs:** helper agents that pin their own model and effort, the
coordination rule and working preferences, a `PreToolUse` hook that refuses
working-tree-destroying git outside a worktree or scratch path, an
after-compaction `SessionStart` hook, and a `Stop` hook that reminds active seats
to post progress to Board at most once an hour. The seat roles, charters, packs
and scripts (including the `@vercel/board` SDK runtime) need the repository: run
`./install.sh` from a clone to get them.


---

## Instructions to the executing Claude session

1. Create `~/.claude/agents/`, `~/.claude/hooks/`, `~/.claude/commands/`,
   `~/.claude/rules/` if missing.
2. Write each file in **Part 1** below verbatim to its stated path. If a file
   already exists, overwrite it (these are the canonical versions).
3. **Merge** — do not overwrite — the settings fragment in **Part 2** into
   `~/.claude/settings.json`: read the existing file, add the `PreToolUse`,
   `SessionStart`, and `Stop` entries to its `hooks` object (create `hooks` if absent, append
   to existing arrays rather than replacing them), and re-validate that
   the result parses as JSON.
4. **Write** the section in **Part 3** to
   `~/.claude/rules/agent-kit-coordination.md`, overwriting it wholesale if
   it already exists — `~/.claude/rules/*.md` is auto-loaded by Claude Code
   at user scope, so this file needs no entry in `CLAUDE.md`. This file is
   OWNED by agent-kit: always overwrite it completely, and never write the
   doctrine into `~/.claude/CLAUDE.md`. If an existing `~/.claude/CLAUDE.md`
   still has a legacy `## Delegation & session modes` section from an older
   install, that section is now a stale second copy — point it out and leave
   it for the operator to delete by hand. Do not attempt to delete or edit it
   yourself: that section has no reliable end boundary (nothing marks where
   it stops before the operator's own following content begins), so an
   automated removal risks eating unrelated text.
5. Run the verification in **Part 4** and report the results.
6. If the machine lacks `node` on PATH in non-interactive shells (the hook
   needs it), say so — the fix is machine-specific (nvm default alias, or
   swap the hook command to an absolute node path).

**Repo-level install (optional, per repository):** for repos that also run
cloud sessions (where `~/.claude` doesn't exist), copy the helper agent
files + the hooks into the repo's `.claude/agents/` and `.claude/hooks/`, add
the same `PreToolUse`, `SessionStart`, and `Stop` blocks to the repo's `.claude/settings.json`, whitelist
`.claude/agents/` and `.claude/hooks/` in `.gitignore` if `.claude/*` is
ignored, and land it as a PR. Repo-specific conventions (lint commands, house
review doctrine, port rules) may be folded into the repo-level copies of the
agent bodies.

---

## Part 1 — files (verbatim)

### `~/.claude/agents/implementor.md`

```markdown
<!-- include:agents/implementor.md -->
```

### `~/.claude/agents/finder.md`

```markdown
<!-- include:agents/finder.md -->
```

### `~/.claude/agents/verifier.md`

```markdown
<!-- include:agents/verifier.md -->
```

### `~/.claude/agents/scout.md`

```markdown
<!-- include:agents/scout.md -->
```

### `~/.claude/agents/reproducer.md`

```markdown
<!-- include:agents/reproducer.md -->
```

### `~/.claude/agents/drafter.md`

```markdown
<!-- include:agents/drafter.md -->
```

### `~/.claude/hooks/after-compaction.mjs`

```javascript
<!-- include:hooks/after-compaction.mjs -->
```

### `~/.claude/hooks/board-reminder.mjs`

```javascript
<!-- include:hooks/board-reminder.mjs -->
```

### `~/.claude/hooks/git-destruction-guard.mjs`

```javascript
<!-- include:hooks/git-destruction-guard.mjs -->
```

## Part 2 — settings fragment (MERGE into `~/.claude/settings.json`)

Add these entries to the `hooks` object (create `hooks` if it doesn't exist;
append to existing `PreToolUse`, `SessionStart` and `Stop` arrays):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node \"$HOME/.claude/hooks/git-destruction-guard.mjs\""
          }
        ]
      }
    ],
    "SessionStart": [
      {
        "matcher": "compact",
        "hooks": [
          {
            "type": "command",
            "command": "node \"$HOME/.claude/hooks/after-compaction.mjs\""
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"$HOME/.claude/hooks/board-reminder.mjs\""
          }
        ]
      }
    ]
  }
}
```

For a **repo-level** install, the command uses the project path instead:
`node "${CLAUDE_PROJECT_DIR:-$PWD}/.claude/hooks/git-destruction-guard.mjs"`.

## Part 3 — the rule (write to `~/.claude/rules/agent-kit-coordination.md`)

```markdown
<!-- include:settings/coordination-rule.md -->
```

## Part 3b — preferences (write to `~/.claude/rules/agent-kit-preferences.md`)

Write this file too, overwriting it wholesale if it exists. It is a separate file from
Part 3; do not merge the two.

```markdown
<!-- include:settings/preferences.md -->
```

## Part 4 — verification

Run both; expected results as noted:

```sh
node --check ~/.claude/hooks/git-destruction-guard.mjs   # → no output (clean)
test -f ~/.claude/rules/agent-kit-preferences.md && echo PREFS   # → PREFS

# settings still valid JSON
node -e "JSON.parse(require('fs').readFileSync(process.env.HOME+'/.claude/settings.json'));console.log('VALID')"
```

Then restart the Claude Code session (agent types and hooks load at session
start) and confirm the new types appear when spawning agents.

## Notes & expected behavior

- Updating an older install: delete every path listed in the repo's
  `settings/retired.md` under `~/.claude/` (among them `rules/claude-infra-delegation.md`,
  `commands/mission.md`, `agents/documentarian.md` and `hooks/agent-model-guard.mjs`),
  and remove the `agent-model-guard` entry from `settings.json`. Two rules loaded side
  by side contradict each other.
- Inside a workflow script, pin a helper with `agentType:`, not `model:`. The
  definition then sets both the model and the effort.
- Start a seat in its role with `claude --agent <role> -n <seat>`.

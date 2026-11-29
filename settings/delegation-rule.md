<!--
  Installed by claude-infra to ~/.claude/rules/claude-infra-delegation.md.
  OWNED BY THE INSTALLER and overwritten wholesale on every ./install.sh — edit it
  here, not there. No `paths:` frontmatter: that would make it load on demand, and
  this has to load at session launch, in every project.

  Keep this short. It sits in the context of every session in every repo, including
  the ones that never run a mission. Anything mission-shaped belongs in
  commands/mission.md, which loads only when invoked.
-->

## Delegation

- **Subagents.** The helpers in `~/.claude/agents/` pin their own model and effort:
  `scout`/`finder`/`implementor` (sonnet, medium), `reproducer` (sonnet, high),
  `verifier` (opus, high). Use them where they fit. Forks, built-in types and an
  explicit `model:` are all fine; spend is watched by the budget, not a hook.
  The seat roles (`cos`, `dev`, `review`, …) are main-thread agents started with
  `claude --agent`, never subagents.
- **The main checkout is integration ground** — pulls, triage, review, coordination.
  Feature commits happen in a worktree.
- **`/mission <issue# | pr# | description>`** for anything that warrants a branch and a
  PR; `/mission end` to decommission. Small conversational work needs none of this.
- Set the tier with `/model` before starting real work: **Fable** when you are in the
  loop clarifying unknowns as it goes, **Opus** for decomposable work meant to run
  unattended.

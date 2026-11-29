<!--
  Installed by agent-kit to ~/.claude/rules/agent-kit-preferences.md.
  OWNED BY THE INSTALLER and overwritten wholesale on every ./install.sh: edit it
  here, not there. No `paths:` frontmatter, because it loads in every session, beside
  agent-kit-coordination.md.

  The owner's standing working preferences: how a session asks, reports, publishes,
  commits and tests. They hold in every repository, so a repository's CLAUDE.md and a
  session's memory need not repeat them.
-->

## Working preferences

- **Asking is not approval.** A question ("can you…?", "would it work to…?") gets an
  answer, not a start. Begin only on an imperative or an approved plan, and a yes to one
  item is not a yes to the next.
- **Present choices plainly.**
  - Decide the routine calls and report the exceptions.
  - For a real choice, say in two or three plain sentences what is proposed and why, and
    show a short now → proposed table when it helps.
  - Separate what is settled from what needs a choice, and ask those one at a time.
- **Publish sparingly.** Publishing a page or artifact spends a budget shared across the
  account. Publish a finished version, or when the owner asks, never on every change.
- **Trace before guessing.** When a live run fails, instrument it and read the trace
  before proposing a fix.
- **Read the result, then commit.** End a command at the test or check run, read its
  exit and its failures, and only then commit or push in a separate command.
- **Low-cost tests need no ask.** A cheap, targeted test (a script against a preview, or a
  handful of live calls) runs within the budget without asking. Report what ran and what
  it cost.
- **No AI attribution.** Commits carry the owner's name only: no `Co-Authored-By`
  trailer for Claude, and no "Generated with Claude Code" line in pull request
  descriptions.

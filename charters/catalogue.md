# Team catalogue

cos chooses a team from here and changes it as the work changes.

## Team sizes

| Team | Seats | When |
|---|---|---|
| Small build | cos, dev | Most work. The default start |
| Product build | cos, dev, dev2, review, design lead, docs | Several features in flight, with visible UI |
| Research or AI product | Product build, plus architect, researcher, prompt lead | Engines, retrieval, model prompts, scored comparisons |
| Analysis | analyst | An analysis repository. A cos only if the work grows |

## Growing and shrinking

- Add a seat only when:
  - one context can no longer hold the work;
  - the work really runs in parallel;
  - or instructions conflict.

  More devs (dev3…devN) come the same way.
- Split seats by the knowledge they hold, never by job title alone. Merge seats that share the same knowledge.
- Close a seat whose work is done, or keep it only while its knowledge is still needed.
- Measure before a change: cost and outcomes per seat, one change at a time.

## Names

| Role | Seat name | Started with |
|---|---|---|
| cos | `<project>-cos` | `claude --agent cos -n <project>-cos` |
| dev | `<project>-dev`, `-dev2`… | `claude --agent dev -n <project>-dev2` |
| review | `<project>-review` | `claude --agent review -n <project>-review` |
| lead | `<project>-ux`, `-prompts`, `-copy` | `claude --agent lead -n <project>-ux` |
| architect | `<project>-arch` | `claude --agent architect -n <project>-arch` |
| researcher | `<project>-research` | `claude --agent researcher -n <project>-research` |
| docs | `<project>-docs` | `claude --agent docs -n <project>-docs` |
| analyst | `<project>-analyst` | `claude --agent analyst -n <project>-analyst` |
| ops | `ops` | `claude --agent ops -n ops` |

A project sets its default role in `.claude/settings.json`: `"agent": "cos"`, or `"analyst"` in an analysis repository.
Then plain `claude` in that repo starts the role, and its handoff and briefing use the name `<project>-<role>` (`ops`
for the ops seat) unless `-n` gives another. Claude Code's own session name stays its default, so a seat that
peers message is started with `-n` or renamed with `/rename`. A second seat of the same role always needs its own `-n`, such as `<project>-dev2`.

## Not seats

- **Workers:** Grok Build and fx doing one work item under cos. Each gets a brief, a short `AGENTS.md`, its own worktree, and a PR through the same review.
- **Helpers:** short-lived subagents a seat calls, such as a scout, a drafter or an implementor.

# agent-kit

A Claude Code kit for running a project as a small, long-lived team of sessions led by
a chief of staff. Each session is a **seat** started in a **role** (cos, dev, review,
lead, …), with a charter that says what it does and a handoff that carries it across
`/clear`. cos opens the seats the work needs, routes the work, runs the review and
merges. Work goes ahead on written checks; the owner's word is kept for what no check
can judge.

Install it once per machine. It adds nine seat roles with their charters, helper agents
that pin their own model and effort, one always-loaded coordination rule, workload packs
a project turns on, the seat commands (`/handoff`, `/ready`, `/exec-briefing`), the ops
scripts, and two hooks.

---

## Background: the Claude 5 generation

Skip this if you already work with these models daily. It's here because the design
below only makes sense against what changed in this generation.

| Model | Context | $/M in | $/M out | Shape of work |
|---|---|---|---|---|
| **Fable 5** | 1M | $10 | $50 | The hardest, longest-running, most ambiguous problems |
| **Opus 5** | 1M | $5 | $25 | Complex agentic coding and enterprise work |
| **Sonnet 5** | 1M | $3 | $15 | Near-Opus quality on coding and agentic work, at Sonnet cost |
| **Haiku 4.5** | 200K | $1 | $5 | Fast and cheap for simple, well-bounded tasks |

*(Haiku has no 5-generation release yet, so the fast tier is still 4.5 — worth knowing,
since it also means a smaller context window than the rest.)*

Four changes matter for anything that coordinates subagents.

**Reasoning depth became a dial, and it is now the main cost lever.** Earlier models
took a fixed thinking-token budget. That's gone — 5-generation models reject it — and
depth is set with an `effort` level from `low` to `max`, defaulting to `high`. This is
a bigger deal than it sounds: near the top of the ladder, effort moves more tokens than
switching model tier does. Two runs on the same model at different effort can differ in
cost by more than the gap between two adjacent models.

**Cheap models got good enough to be real workers.** Sonnet 5 lands close to Opus on
coding and agentic tasks. Handing execution to a cheaper tier used to be a real quality
trade; now it mostly isn't, provided the work has already been specified. That single
fact is what makes a planner/worker split worth building around rather than just
tolerating.

**They behave differently, and in opposite directions.** Opus 5 delegates to subagents
*readily* — the previous generation under-reached and had to be pushed, this one needs
a cap. Fable 5 goes further and is genuinely good at sustaining many parallel
subagents, so it wants the opposite advice: delegate freely, asynchronously, and keep
them long-lived. Guidance written for one is wrong for the other.

**They need less instruction, not more.** Anthropic removed over 80% of Claude Code's
system prompt for these models with no measured loss, because they handle by judgment
what earlier models needed spelled out. Prompts and rule files tuned for a previous
generation tend to be *over*-prescriptive now, and can make output worse rather than
better.

The last two are why this repo enforces things in hooks and keeps its prose short:
behavior guidance ages badly across a model generation, and mechanical constraints
don't.

---

## Why

Claude Code lets a session spawn subagents. Left alone, three things go wrong.

**Subagents silently inherit the session's model and reasoning effort.** The `model`
parameter is optional, so a subagent doing mechanical work — reading files, applying a
written spec — quietly runs on the frontier model at whatever depth the session was
set to. It works, and it costs several times what it should. Effort is worse than
model here: it's not a parameter the harness exposes at all, so nothing can observe it
at spawn time.

**Runs aren't reproducible.** If the tier a subagent used depends on whatever the
session happened to be set to that day, two runs of the same work aren't comparable,
and neither is their cost.

**Agents will clear things that block them.** A review agent that finds a dirty
working tree will, given a shell, "fix" it. On a machine running several sessions at
once, that tree may hold someone else's uncommitted work.

The first two are handled by helper definitions that pin their own model and effort:
use a helper and the tier is decided once, in a file. Forks and built-in types are
allowed, and spend is watched by the budget rather than refused by a hook. The third
is a hook, because prose in a prompt is a suggestion and a `PreToolUse` hook is not.

**On cost, honestly.** Read the table above and the spread is about 1.7× from Opus to
Sonnet, 3.3× from Fable — real, but not the order of magnitude people assume. The more
durable reasons to pin are reproducibility, and the fact that the tiers draw on
separate rate-limit buckets, so pinned workers never contend with the orchestrator's
own turns. Effort compounds it: an unpinned worker can be running several times deeper
than the job needs, on top of running on the wrong model.

This mirrors what others have measured independently: a frontier model planning with
cheaper models executing beats frontier-everywhere on both quality and cost, because
only a few moments in a task — the decomposition, the design calls — actually need
frontier reasoning. Once those collapse into an explicit spec, a cheaper model just
follows it.

---

## What you get

**Nine seat roles.** Each is a main-thread agent with a charter in `charters/`. Start a
session in a role with `claude --agent <role> -n <seat>`; a project can make
one the default with `"agent": "cos"` in its `.claude/settings.json`.

| Role | Job |
|---|---|
| `cos` | Coordinates one project: opens seats, routes work, runs the gate, merges. Writes no product code |
| `dev` | Builds one piece of work at a time in its own worktree, one PR each |
| `review` | Runs `/code-review` on every PR by number and sees the findings answered |
| `lead` | Holds one area's rules and approves work in it: design (UI and UX), prompts, copy |
| `architect` | Owns how the product is built: data shape, engines, migrations |
| `researcher` | Owns plans and proof: research, harnesses, scored comparisons |
| `docs` | Keeps documents true and verifies docs-only PRs |
| `analyst` | The solo seat of an analysis repository |
| `ops` | Across projects: measures and tunes how the teams run |

`charters/catalogue.md` holds the team sizes, the seat names and the command that opens
each seat.

**Six helper agents** a seat calls as subagents, each pinning its own model and effort:

| Helper | Model | Effort | For |
|---|---|---|---|
| `scout` | sonnet | medium | Read-only recon: map a subsystem, find call sites |
| `finder` | sonnet | medium | Hunt one angle of a diff, report every candidate |
| `implementor` | sonnet | medium | Execute one written work package |
| `reproducer` | sonnet | high | Make a confirmed finding actually happen, in a sandbox |
| `verifier` | opus | high | Adversarially judge one finding against the code |
| `drafter` | opus | high | Write judgment-bearing rows or prose against a schema |

Forks and built-in agent types are fine too; nothing refuses them.

**One coordination rule**, loaded in every session: how seats and messages work, what
goes ahead on written checks, the budget, what needs the owner's word, and the rules
every project shares. **Working preferences** load beside it.

**Five workload packs** (`packs/`): web, data, AI, research and analysis. A project
imports the ones that fit, for example `@~/.claude/packs/web.md` in its CLAUDE.md.

**Seat commands.** `/handoff` writes a seat's handoff before `/clear`; `/ready` picks it
up in the fresh session; `/exec-briefing` gives the owner one page across the seats.
Handoffs live at `~/dev/handoffs/<project>/<seat>.md`.

**Two hooks.** One refuses working-tree-destroying git outside a worktree or scratch
path. The other, after a compaction, points the seat back at its handoff and charter.

---

## Install

If you'd rather not run it yourself, skip to [Let Claude install it](#let-claude-install-it)
and paste the prompt there into a Claude Code session.

```sh
git clone https://github.com/rdtiv/agent-kit.git && cd agent-kit
./install.sh
```

Then **restart your Claude Code sessions** — agents, commands, and hooks load at
session start.

No git on the machine? Paste `setup-prompt.md` into a Claude Code session and say
"execute this". It contains everything inline.

### Let Claude install it

Paste this into a fresh Claude Code session. It covers a first install and an
update, including the one step the installer deliberately won't do for you.

```text
Install agent-kit on this machine.

1. Clone https://github.com/rdtiv/agent-kit.git into ~/dev (or pull if it's
   already there), then run ./install.sh from the repo root.
2. Show me the installer's output, including anything it says it retired.
3. If it warns that ~/.claude/CLAUDE.md still has a legacy
   "## Delegation & session modes" section: show me those exact lines and the
   two lines on either side, then wait for me to confirm before deleting them.
   Do not guess where the section ends — my own preferences may sit right under
   it with no heading between.
4. Run ./verify.sh and tell me the pass count and any failures.
5. Summarise what changed in ~/.claude, and remind me to restart my sessions.

Don't modify anything outside ~/.claude and the clone.
```

**After it finishes, restart your sessions.** Then start a project's first seat with
`claude --agent cos -n <project>-cos` in its repository.

### Let Claude set up a repository

For a repo whose cloud sessions need their own copy — run this from a session in
the **agent-kit** clone:

```text
Sync agent-kit into <path-to-my-repo>.

1. Run ./sync-repo.sh --scan ~/dev first and show me which repos already have an
   install and at what version.
2. Then ./sync-repo.sh <path-to-my-repo> --dry-run and show me the full report —
   especially anything it says it would retire, and any .gitignore warning.
3. If that looks right: create a worktree in that repo for the sync
   (git worktree add .claude/worktrees/wt-infra-sync -b chore/sync origin/main),
   run the sync into it with --allow-worktree, and open a PR from there.

Do not commit to that repo's main checkout, and do not touch its agent bodies —
those are the repo's own.
```

### Updating from a previous version

```sh
cd agent-kit && git pull && ./install.sh
```

Three things worth knowing:

**Always use `./install.sh` — never copy files by hand.** The charters, agents, rules,
hooks and settings entries have to move together, and the installer also retires what
an earlier version left behind.

**The installer retires things, not just adds them.** Artifacts removed upstream are
deleted from `~/.claude` and unwired from your `settings.json` on the next run. If an
earlier version installed `/mission`, the subagent pinning hook, the old delegation
rule, a `session-protocol.sh` hook or an `orchestrate.md` command, those go away
automatically.

**One thing the installer deliberately won't touch.** Early versions appended a
`## Delegation & session modes` section to `~/.claude/CLAUDE.md`. Doctrine now ships as
its own file, so that section is a stale second copy. The installer prints a warning
but will not remove it, because on a real machine it's followed immediately by your own
preferences with no heading between them, and any automatic boundary-guessing would
take those with it. **Delete that section by hand once**, and the warning stops.

Re-running the installer is always safe; it's idempotent.

---

## Using it

**1. Start the project's cos** in its repository:

```text
claude --agent cos -n <project>-cos
```

cos reads its charter. With a handoff it picks up where it left off; without one it reads
the situation, sets up what the project lacks, and opens the first team, starting with
itself and one dev.

**2. Seats come and go through cos.** cos opens each seat in its own Herdr tab with
`claude --agent <role> -n <seat>` (one name per seat, such as `<project>-dev2`), hands it
a brief, and reports to the
project's Board channel. Before a `/clear`, a seat runs `/handoff`; the fresh session
runs `/ready`.

**3. Solo work** is a plain session in the dev role, in its own worktree:
`claude -w <name> --agent dev -n <project>-dev`. The name is what `/handoff` and `/ready` key on.

**4. Review before every merge.** The review seat (or cos, in a small build) runs
`/code-review high --comment <PR>` by PR number, from its own checkout.

**5. The pinned review** is still here as `/review-pinned <level> [target]`, run beside
`/code-review` on the first PRs.

It reviews any diff you aim it at — a PR number, a branch, a ref range, a path, or a free-form
narrowing like `only src/auth`, all passed through verbatim as scope guidance:

```text
/review-pinned high            # current branch's diff, default level
/review-pinned max 42          # deepest pass, scoped to PR 42
/review-pinned high no-exec    # skip the reproduction gate
```

Level is `low` | `medium` | `high` | `xhigh` | `max`, defaulting to `high`, and it
degrades by **breadth, not rigor**: the verifier tier and the verdict ladder are the
same at every level, so a `low` finding means what a `max` finding means — only the
number of hunting angles, the report cap, and the optional stages change. `high` and up
add a reproduction gate that tries to make a confirmed finding *actually happen* in a
sandbox; that gate is the `reproducer` role's entire reason to exist, and `no-exec` is
what turns it off. `xhigh` and `max` add a sweep that hunts only for what the earlier
passes missed.

Run it to clean **before** inviting a remote or CI reviewer, never alongside one: two
reviewers working the same diff land duplicate and conflicting fixes on one branch, and
you end up rebasing your own work onto a reviewer's equivalent commit. The review seat's
`/code-review` is the gate; this pinned review runs beside it on the first PRs, and
retires once `/code-review` matches what it finds.

Small conversational work needs none of this: plain prompting is fine.

---

## Behaviors that look like bugs

- **A commit message describing destructive git gets denied** from a non-scratch
  directory. The guard inspects the command text, and an incident write-up contains
  exactly those words. Use `git commit -F <file>` and `gh pr --body-file <file>`.
- Workflow-internal `agent()` calls bypass hooks entirely — so use a pinned
  `agentType:` inside the workflow script, **not** `model:`. Measured: `agentType:
  "finder"` resolves to sonnet at `effort=medium` per its definition, while
  `model: "sonnet"` alone still runs at the *session's* effort. A bare `model:` pin
  carries one axis and silently leaks the other.

---

## Reference: what lands where

| Path | What |
|---|---|
| `~/.claude/agents/` | The nine seat roles and the six helpers |
| `~/.claude/charters/` | A charter per role, and `catalogue.md` |
| `~/.claude/packs/` | The workload packs a project imports |
| `~/.claude/rules/agent-kit-coordination.md` | The always-loaded coordination rule. Installer-owned and overwritten every run |
| `~/.claude/rules/agent-kit-preferences.md` | The owner's working preferences, loaded beside it |
| `~/.claude/commands/` | `/handoff`, `/ready`, `/exec-briefing`, `/review-pinned` |
| `~/.claude/scripts/` | What a seat runs: `seat.py`, `briefing.py`, `fleet.py`, `landed.sh` (is every file of a branch landed?), and the ops scripts `compactions.py`, `first_turn.py`, `wt_audit.py`, each taking `--project` |
| `~/.claude/hooks/git-destruction-guard.mjs` | Denies `reset --hard`, `clean -f`, `checkout .`, `checkout <ref> -- <path>`, non-staged `restore`, `stash drop` outside `.claude/worktrees/` and scratch paths. Matches quote-stripped text, so merely *mentioning* those commands in a string is fine |
| `~/.claude/hooks/after-compaction.mjs` | After a compaction, points the seat at its handoff and its role's charter |
| `~/.claude/workflows/` | Dynamic workflows the harness discovers by name, currently `code-review-pinned.js`. **Shared ground:** only files carrying the `agent-kit-owned` marker on line 1 (or the older `claude-infra-owned`) are ever overwritten |
| `~/.claude/settings.json` | Hook wiring, merged into whatever is already there |

---

## Repo-level install

Cloud sessions don't see `~/.claude`, so a repo that runs them needs its own copy under
`.claude/`. Use the sync tool rather than copying by hand:

```sh
./sync-repo.sh --scan ~/dev              # which repos have it, and at what version
./sync-repo.sh ~/dev/myrepo --dry-run    # see what would change

# Sync into a worktree, so the commit doesn't land on your integration ground:
git -C ~/dev/myrepo worktree add .claude/worktrees/wt-infra-sync -b chore/sync origin/main
./sync-repo.sh ~/dev/myrepo/.claude/worktrees/wt-infra-sync --allow-worktree
# commit + PR from that worktree, then remove it
```

It splits the tree by who owns what. **Hooks** are pure mechanism and get overwritten.
**Agent frontmatter** is owned here and patched in place. **Agent bodies belong to the
repo** — its own lint commands, house review conventions — and are never written, only
reported as drift. `settings.json` is merged, so unrelated hooks survive. Files removed
upstream are retired downstream. `.gitignore` is reported on but never edited: if
`.claude/*` is ignored, it needs `!.claude/agents/`, `!.claude/hooks/`,
`!.claude/commands/`, `!.claude/scripts/`, `!.claude/workflows/`, and
`!.claude/.agent-kit-version`.

**Your own workflows are safe.** Every copy loop is source-driven — it walks *this*
repo's files, so a workflow with no counterpart here is never visited and never
removed, and deletion only ever happens for paths named explicitly in
`settings/retired.md`. The one case that needed more than that is a name collision,
which the ownership marker handles: a same-named workflow you wrote is reported and
left alone rather than overwritten.

The tool never commits. It leaves a dirty tree so the change lands through that repo's
own review gate.

---

## Verifying

```sh
./verify.sh          # also run automatically by ./install.sh
```

129 checks: both guard behavior matrices, every agent pinning both axes, install and
doctrine propagation including idempotency and the migration from older layouts,
`setup-prompt.md` matching a fresh generation, the shipped workflow parsing and not
shadowing the built-in `code-review`, and `sync-repo.sh` against a downstream that
carries both retired artifacts *and* its own repo-owned hooks, commands and workflows
— the latter must survive a sync untouched, including a workflow that collides with
ours by name. Everything runs against scratch copies; it never writes to `$HOME`, to
this repo, or to any downstream.

---

## Contributing changes

Edit here, commit, then on each machine `git pull && ./install.sh`. For repos carrying
a repo-level copy, `./sync-repo.sh <path>` and land it as a PR there.

`setup-prompt.md` is **generated** — edit `settings/setup-prompt.template.md` and run
`node build-setup-prompt.mjs`. `./verify.sh` fails if the committed copy doesn't match
a fresh generation.

# agent-kit

A Claude Code kit for running each project as a small team of long-lived sessions,
led by a chief of staff.

Each session is a **seat** started in a **role**: cos, dev, review, lead and so on. It
carries a **charter** that says what the role does, and a **handoff** that carries its
state across `/clear`. cos opens the seats the work needs, routes the work, runs the
review and merges. Work goes ahead on written checks; the owner's word is kept for what
no check can judge. Each project reports its status to its own channel on
[Vercel Board](https://vercel.com/docs/board).

```text
you ──► cos (one per project) ──► seats: dev, review, leads …  ──► PR ──► review ──► checks ──► merge
                     │                                                                  │
                     └──────────────── status to <repo>/status on Board ◄───────────────┘
```

---

## Why

Running real projects with Claude Code taught a few things the platform doesn't give you
by itself:

- **Seats outlive conversations.** A seat with a named handoff picks up exactly where it
  left off after `/clear` or a compaction. A fresh session without one starts blind.
- **One coordinator owns merges, shared resources and production.** When every session
  can merge or load, mistakes come from whichever agent acted on its own call.
- **Written checks beat permission prompts.** A merge goes ahead when the review is
  posted, the checks are green and the preview is built. A failed check goes to the
  owner. The owner's word is kept for a short list: rules files, credentials, the only
  copy of anything, which model the product's users get, and spend past the budget.
- **Less standing instruction is better.** Current models need less, not more. One
  always-loaded rule covers every project; packs and charters load only where they apply.
- **Remove scaffolding as the platform catches up.** v2 retired its own subagent pinning
  hook and the `/mission` command once Claude Code's built-ins covered them.

---

## What you get

**Nine seat roles.** Each is a main-thread agent with a charter in `charters/`. Start a
session in a role with `claude --agent <role> -n <seat>`. Or set the repo's default role
once, `{"agent": "cos"}` in its `.claude/settings.json`, and plain `claude` there starts
the role, with its handoff filed as `<project>-cos`. Give `-n` when other seats will message
it, since peers address a session by its own name.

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

Handoffs live at `~/dev/handoffs/<project>/<seat>.md`, keyed by the repository's folder name,
so two repositories with the same folder name share one handoff folder: give them
different names. **A handoff is a file on one machine.** Working a repo on both Macs is fine, but the best
practice is one machine per seat. `/handoff` keeps the local file as primary and attaches it
to its Board post (stamping `handoff_att` and `handoff_at` on the root card), and
`board.py fetch-handoff` syncs newer Board attachments by attachment ID and SHA-256 hash
(protecting unuploaded local edits; pass `--stdout` to inspect without modifying disk or
`--force` to replace while preserving `.md.prev`). Board shows from either Mac which machine holds each seat.
Checking a seat out moves its handoff to `closed/`, so the folder holds only open seats.

**Board check-in and seat inbox.** Every seat checks in on its repo's channel, `<repo>/status`, when it
starts (`board.py checkin`, backed by `board.mjs` and the pinned `@vercel/board@0.81.0` SDK),
posts its state there (`working`, `paused`, `blocked`, `done`, `handoff`, or `off`), and checks out when it is closed. Use `paused` when intentionally parking mid-task (for travel or interruption) so the seat stays open without overloading `handoff` or triggering stale-`working` alerts. Check-in automatically creates the
channel if missing and resumes any open thread for that seat across Mini and Air. Nested
profile paths (`<repo>/<seat>`, up to 128 chars) are supported natively while local thread
caches and handoffs stay flat (`<repo>--<seat>.md`). The thread's root post is the seat's
card: each status rewrites it to the latest line and updates root labels only (never
repeating `state=` on replies so channel filters stay accurate), while posting the line as a
reply for history. A channel lists threads by when they started, and a reply doesn't move a
thread, so a seat's first check-in or status on a new day closes its earlier card and starts
a fresh one, carrying its handoff. Any seat (especially `cos`) can check or wait on its
native Board inbox via `board.py inbox --unread`, `board.py inbox --wait 30m`
(for event-driven background wake when another seat or teammate mentions
`@<principal-handle>/<seat>` or `@[actor-id]`), and
`board.py inbox --mark-read <id>`. To clean up abandoned seat threads left open when a
session closed without running `board.py checkout`, run `board.py sweep` (preview-only by
default: flags owned non-CoS threads idle >7d or `done` >24h; customize with `--older-than` /
`--done-older-than`, pass `--include-cos` to include `cos`/`*-cos`, and pass `--apply` to
re-read each candidate with atomic label preconditions and mark it `state=off, closed=true`
with an audit reply — foreign-principal threads and recently active/label-reopened threads are
left untouched). Channel names are the repo's folder name in lowercase, with
any character other than a letter, digit, `_` or `-` turned into `-` (`My.App` posts to
`my-app/status`), so folder names that differ only in case or punctuation share a channel:
give them different names. Set `BOARD_URL` (or `BOARD_SCOPE`) in the `env` of
`~/.claude/settings.json` so every session reaches the right board.

**Machine and repo registry (`fleet/machines`).** Each machine (macOS, Linux, or Windows)
self-registers its local git repositories, linked worktrees, installed CLIs (`claude`,
`agy`, `herdr`, `vercel`, `gh`, `docker`, `az`, `pwsh`), abstract Herdr peer labels, and
optional capability tags (up to 10) onto a single durable root card in `fleet/machines`:

```sh
node ~/.claude/scripts/board.mjs register-machine
node ~/.claude/scripts/board.mjs machines --repo acme-app
node ~/.claude/scripts/board.mjs machines --cap office-lan --cap file-servers --json
```

`register-machine` edits the machine's card in place with zero heartbeat reply spam, budgets
card size strictly under Board's 10,000-character limit, rejects `file://` remotes and
UNC/network roots, strips URL credentials, aliases non-home root paths (`root#1/...`), and
requires explicit `BOARD_URL` or `BOARD_SCOPE` for live runs so scheduled timers never publish
inventory to an unintended board. Keep machine-specific roots (absolute or `~/...`) and
abstract capability tags in untracked `~/.config/agent-kit/machine.json` (never commit secrets
or internal share/UNC paths):

```json
{
  "label": "office-win",
  "tier": "workstation",
  "roots": ["C:\\dev"],
  "capabilities": ["office-lan", "file-servers"]
}
```

Scheduled timers do **not** inherit `~/.claude/settings.json` env vars, so pass `BOARD_URL`
(and `BOARD_TOKEN` on headless Windows hosts without `vercel login`) plus quoted absolute paths:

- **macOS (`launchd`, every 15m):** set `ProgramArguments` to absolute paths such as
  `["/opt/homebrew/bin/node", "/Users/<you>/.claude/scripts/board.mjs", "register-machine"]`
  (`launchd` does not expand `~`) and set `BOARD_URL` inside `EnvironmentVariables`.
- **Windows (`cmd.exe` + Task Scheduler):** copy `scripts\board.mjs` and
  `scripts\machine-registry.mjs` to `%USERPROFILE%\.claude\scripts\`, copy
  `scripts\board-runtime\package.json` and `scripts\board-runtime\package-lock.json` to
  `%USERPROFILE%\.claude\lib\board\`, run `npm ci --omit=dev` inside
  `%USERPROFILE%\.claude\lib\board`, set user env `BOARD_URL` (plus `BOARD_TOKEN` or
  `vercel login`), and run from `cmd.exe`:
  `schtasks /Create /SC MINUTE /MO 15 /TN "AgentKitMachineRegistry" /TR "\"C:\Program Files\nodejs\node.exe\" \"%USERPROFILE%\.claude\scripts\board.mjs\" register-machine"`.

`board.mjs machines` computes freshness dynamically from `updated_at`: `online` (<= 30m),
`stale` (<= 24h), or `offline` (> 24h).

**CI hygiene defaults.** `charters/cos.md`, `charters/ops.md`, and `charters/review.md` carry
default GitHub Actions guardrails for multi-seat repos: PR `concurrency` with
`cancel-in-progress: true`, parallel test workers, `paths-ignore` for `docs/**` and
`evidence/**` on heavy suites, lint-only checks on draft PR pushes with full runs on
`ready_for_review` and `main`, folding sub-minute secret scans into the main job where
practical, and flagging slow-suite or scratch-test regressions.

**Three hooks.** `git-destruction-guard.mjs` (`PreToolUse`) refuses working-tree-destroying
git outside a worktree or scratch path. `after-compaction.mjs` (`SessionStart`) points a
compacted seat back at its handoff and charter. `board-reminder.mjs` (`Stop`) reminds an
active seat at most once an hour when it did real work (including CoS orchestration such as
`herdr pane run`, `gh pr merge`, or `gh run rerun`) without posting to Board.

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
   (git worktree add .claude/worktrees/wt-kit-sync -b chore/sync origin/main),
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
cos                  # resolves <XX>-cos (e.g. ak-cos) and primes checkin/handoff/inbox
cos ap               # explicit two-letter prefix (reused while local handoff/Board thread exists)
```

`./install.sh` copies `scripts/seat-launch.mjs` into `~/.claude/scripts/` and installs `# agent-kit-owned` `cos` and `seat` shims into `~/.local/bin` (ensure `~/.local/bin` is on your `PATH`; existing non-agent-kit files or symlinks there are left untouched). Running `cos` resolves `<XX>-cos` from existing local handoffs or open Board thread files in `~/dev/handoffs/<project>/` on this machine (or two-letter repo initials when none exist locally), launches `claude --agent cos -n <XX>-cos`, and primes the session to run `board.py checkin`, `fetch-handoff`, `inbox --unread`, and `seat.py` immediately. Pass `--no-prime` for a blank prompt, `--dry-run` to preview the command, or run `claude --agent cos -n <project>-cos` directly.

cos reads its charter. With a handoff it picks up where it left off; without one it reads
the situation, sets up what the project lacks, and opens the first team, starting with
itself and one dev.

**2. Seats come and go through cos.** cos opens each seat in its own Herdr tab (`herdr tab create`, never a sibling split pane inside `cos`) with
`seat <role>` (such as `seat dev`, `seat dev2`, `seat review`) or
`claude --agent <role> -n <seat>`, hands it
a brief, and reports to the
project's Board channel. To run a role interactively on Antigravity (`agy`) or Grok Build
(`grok`) with the exact same role-based seat naming, pass `--runtime agy` (`--agy`) or
`--runtime grok` (`--grok`):

```text
seat review ap-review2 --runtime agy     # interactive `agy -i "<prime>"`, Board runtime=gemini
seat dev ap-dev2 --runtime grok          # interactive `grok --rules "<rules>"`, Board runtime=grok
```

`seat` exports `AGENT_KIT_SEAT`, `AGENT_KIT_ROLE`, and `AGENT_KIT_RUNTIME` for that Herdr
pane, forwards unset `BOARD_SCOPE` / `BOARD_URL` / `BOARD_NAME` from `~/.claude/settings.json`'s
`env` block (never forwarding secrets such as `BOARD_TOKEN`, and never overriding explicit shell
env vars or `--no-board`), checks the seat in on Board with `runtime=gemini|grok`, launches the
interactive TUI (never headless `-p`), and runs single-shot `board.mjs checkout --if-open` when
the session exits. Global hooks in `~/.gemini/config/hooks.json` and
`~/.grok/hooks/agent-kit.json`, global rules in `~/.gemini/config/rules/agent-kit-board.md` and
`~/.grok/rules/agent-kit-board.md`, and Antigravity's terminal sandbox allow-list in
`~/.gemini/antigravity-cli/settings.json` preserve seat identity and Board access across `/new`
and `/clear` resets. Hook, rule, and sandbox paths verified 2026-12-15 against first-party docs:
Antigravity CLI keeps preferences and `permissions.allow` sandbox mounts in
`~/.gemini/antigravity-cli/settings.json` ([Antigravity Sandbox](https://antigravity.google/docs/sandbox/),
[Antigravity Permissions](https://antigravity.google/docs/permissions); `./install.sh` merges
absolute `read_file` rules for `~/.claude/scripts`, `~/.claude/lib/board`, and `~/.claude/charters`
plus `write_file` for `~/dev/handoffs` without touching other preferences or `deny`/`ask` rules —
note that filesystem mounts alone do not grant network access if Antigravity's terminal sandbox
restricts outbound HTTP to Vercel Board; hooks placed in `settings.json` are explicitly ignored),
loads global hooks from
`~/.gemini/config/hooks.json` ([Antigravity Hooks](https://antigravity.google/docs/hooks/)), and
loads global modular rules from `~/.gemini/config/rules/*.md`
([Antigravity Rules](https://antigravity.google/docs/rules)); Antigravity exposes `SessionStart`
(and per-turn `Stop`) with no `SessionEnd` event, so checkout relies on `seat`'s exit/signal trap
and `board.py sweep` for hard-killed panes. Grok Build loads personal hooks from
`~/.grok/hooks/*.json` ([Grok Build Hooks](https://docs.grok.com/build/features/hooks)) and
supports both `SessionStart` and `SessionEnd` (with `runtime-session-end.mjs` deferring to a live
`seat` launcher to avoid duplicate `"session closed"` replies). `./install.sh` also probes common
Node install paths over non-interactive SSH (`/opt/homebrew/bin`, `/usr/local/bin`, `volta`,
`mise`, `asdf`, `fnm`, and `nvm`) before failing fast without mutating `$HOME`.
Before a `/clear` in Claude, a seat runs `/handoff`; the fresh session runs `/ready`.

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

- **Unquoted destructive git outside a worktree is denied.** `git-destruction-guard.mjs`
  strips quoted strings and heredoc bodies and anchors on actual `git` subcommands, so
  commit messages, filenames like `src/restore.py`, and `git clean -n` pass cleanly.
  Unquoted destructive commands outside `.claude/worktrees/`, `/tmp`, or `scratchpad` are
  still denied; run those in a terminal by hand.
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
| `~/.claude/scripts/` | What a seat runs: `board.mjs` (direct `@vercel/board` SDK client), `machine-registry.mjs` (cross-platform machine/repo discovery for `fleet/machines`), `board.py` shim, `seat.py`, `briefing.py`, `fleet.py`, `landed.sh` (is every file of a branch landed?), and the ops scripts `compactions.py`, `first_turn.py`, `wt_audit.py`, each taking `--project` |
| `~/.claude/lib/board/` | Pinned `@vercel/board` runtime installed by `./install.sh` (cached by lockfile hash) |
| `~/.claude/hooks/git-destruction-guard.mjs` | Denies `reset --hard`, `clean -f` (not `-n`/`--dry-run`), `checkout .`, `checkout <ref> -- <path>`, non-staged `restore`, `stash drop` outside `.claude/worktrees/` and scratch paths. Strips quoted text and heredoc bodies, tracks `cd <safe-path> &&`, and anchors on git subcommands |
| `~/.claude/hooks/after-compaction.mjs` | After a compaction, points the seat at its handoff and its role's charter |
| `~/.claude/hooks/board-reminder.mjs` | `Stop` hook: reminds an active seat at most once an hour when it did real work without posting to Board (silent when Board is unconfigured or inside Grok Build) |
| `~/.claude/hooks/runtime-session-start.mjs` | `SessionStart` hook for Antigravity (`agy`) and Grok Build (`grok`): suppresses duplicate same-day check-ins when the launch thread is already open, re-checks in after closure or overnight rollover, and injects seat/charter context in Antigravity |
| `~/.claude/hooks/runtime-session-end.mjs` | `SessionEnd` hook for Grok Build (`grok`): defers to a live `seat` launcher (preventing duplicate `"session closed"` replies) and falls back to `checkout --if-open` (guarded by atomic CAS on `launch_id` + `closed` when `AGENT_KIT_LAUNCH_ID` is set) when launched directly or after a killed launcher |
| `~/.claude/workflows/` | Dynamic workflows the harness discovers by name, currently `code-review-pinned.js`. **Shared ground:** only files carrying the `agent-kit-owned` marker on line 1 (or the older `claude-infra-owned`) are ever overwritten |
| `~/.claude/settings.json` | Claude Code hook wiring, merged into whatever is already there |
| `~/.gemini/config/hooks.json` | Antigravity CLI hook wiring (`"agent-kit"` entry merged non-destructively, preserving operator hooks) |
| `~/.gemini/antigravity-cli/settings.json` | Antigravity CLI terminal sandbox `permissions.allow` entries (`read_file` for `~/.claude/scripts`, `~/.claude/lib/board`, `~/.claude/charters`; `write_file` for `~/dev/handoffs`) merged non-destructively |
| `~/.gemini/config/rules/agent-kit-board.md` | Installer-owned global Board & seat rules auto-loaded by Antigravity CLI (never touches `GEMINI.md`) |
| `~/.grok/hooks/agent-kit.json` | Installer-owned `SessionStart` / `SessionEnd` hooks for Grok Build CLI (leaves other `~/.grok/hooks/*.json` files untouched) |
| `~/.grok/rules/agent-kit-board.md` | Installer-owned global Board & seat rules auto-loaded by Grok Build CLI (never touches `AGENTS.md` or `config.toml`) |
| `~/.local/bin/{cos,seat}` | One-word interactive seat launchers (`# agent-kit-owned` shims) supporting `--runtime claude|agy|grok` |

---

## Repo-level install

Cloud sessions don't see `~/.claude`, so a repo that runs them needs its own copy under
`.claude/`. Use the sync tool rather than copying by hand:

```sh
./sync-repo.sh --scan ~/dev              # which repos have it, and at what version
./sync-repo.sh ~/dev/myrepo --dry-run    # see what would change

# Sync into a worktree, so the commit doesn't land on your integration ground:
git -C ~/dev/myrepo worktree add .claude/worktrees/wt-kit-sync -b chore/sync origin/main
./sync-repo.sh ~/dev/myrepo/.claude/worktrees/wt-kit-sync --allow-worktree
# commit + PR from that worktree, then remove it
```

It splits the tree by who owns what. **Hooks** are pure mechanism and get overwritten.
**Helper agent frontmatter** is owned here and patched in place; seat roles are user
scope only and never synced. **Agent bodies belong to the repo** — its own lint commands, house review conventions — and are never written, only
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

261 checks: the git guard's behavior matrix, the after-compaction hook, every helper agent
pinning both its model and effort, install and rule propagation (including idempotency,
the retirement of what earlier versions installed, and the migration from older
layouts), `setup-prompt.md` matching a fresh generation, every script a charter names
shipping, the shipped workflow parsing and not shadowing the built-in `code-review`, and
`sync-repo.sh` against a downstream that carries retired artifacts *and* its own
repo-owned hooks, commands, agents and workflows. The latter must survive a sync
untouched. Everything runs against scratch copies; it never writes to `$HOME`, to
this repo, or to any downstream.

---

## Contributing changes

Edit here, commit, then on each machine `git pull && ./install.sh`. For repos carrying
a repo-level copy, `./sync-repo.sh <path>` and land it as a PR there.

`setup-prompt.md` is **generated** — edit `settings/setup-prompt.template.md` and run
`node build-setup-prompt.mjs`. `./verify.sh` fails if the committed copy doesn't match
a fresh generation.

**Working on Board (`scripts/board.mjs`):**
- Always write through `board.py` / `board.mjs` rather than raw `vercel board post`/`reply`
  so root cards, labels, and cross-Mac seat continuity stay intact.
- Keep state labels (`state`, `seat`, `machine`, `closed`, `handoff_att`, `handoff_at`) on
  thread root cards only — never on replies.
- Preserve hosted Vercel CLI auth compatibility: `vercel@50.28.0+ api -i` emits `HTTP 200 OK`
  (no `/1.1` or `/2`) and requires `--scope <team>` so `teamId` is not overwritten by
  `config.currentTeam`, while binary attachment transfers stay on direct presigned `fetch`.
- Channels cannot be deleted in `@vercel/board@0.81.0`: run automated tests via `./verify.sh`
  (which executes `tests/board-sdk.test.mjs`, including real SQLite `local.db` on Node 22),
  and use `--channel agent-kit-test` for any live smoke test.

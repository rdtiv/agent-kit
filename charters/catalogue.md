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
| cos | `<XX>-cos` | `cos` (or `claude --agent cos -n <project>-cos`) |
| dev | `<XX>-dev`, `-dev2`… | `seat dev` / `seat dev2` (or `claude --agent dev -n <project>-dev2`) |
| review | `<XX>-review` | `seat review` (or `claude --agent review -n <project>-review`) |
| lead | `<XX>-ux`, `-prompts`, `-copy` | `seat ux` / `seat prompts` / `seat copy` |
| architect | `<XX>-arch` | `seat arch` (or `claude --agent architect -n <project>-arch`) |
| researcher | `<XX>-research` | `seat research` (or `claude --agent researcher -n <project>-research`) |
| docs | `<XX>-docs` | `seat docs` (or `claude --agent docs -n <project>-docs`) |
| analyst | `<XX>-analyst` | `seat analyst` (or `claude --agent analyst -n <project>-analyst`) |
| ops | `ops` | `seat ops` (or `claude --agent ops -n ops`) |

`./install.sh` installs `scripts/seat-launch.mjs` into `~/.claude/scripts/` and `cos`/`seat` shims in `~/.local/bin`. Running `cos` in a repository resolves `<XX>-cos` (reusing an existing local `<XX>-cos` handoff or open Board thread on this machine if present, otherwise deriving two-letter initials from the main checkout name, or taking an explicit prefix such as `cos ap`) and primes the session to run `board.py checkin`, `fetch-handoff`, `inbox --unread`, and `seat.py` on launch (with `--channel agent-kit/status` on both Board calls for `ops`). Pass `--runtime agy` (or `--agy`/`--gemini`) for an interactive Antigravity seat (`agy -i ...`) or `--runtime grok` (or `--grok`) for an interactive Grok Build seat (`grok --rules ...`), keeping the exact same role-based seat names (`<XX>-review2`, `<XX>-dev2`) and stamping `runtime=gemini|grok` on Board. Pass `--no-prime` for a blank prompt, `--no-board` to skip launcher-side Board lifecycle calls, or `--dry-run` to print the command without launching.

A project may also set its default role in `.claude/settings.json`: `"agent": "cos"`, or `"analyst"` in an analysis repository.
Then plain `claude` in that repo starts the role, and its handoff and briefing use the name `<project>-<role>` (`ops`
for the ops seat) unless `-n` gives another. Claude Code's own session name stays its default, so a seat that
peers message is started with `cos`/`seat`, `-n`, or `/rename`. A second seat of the same role always needs its own name, such as `seat dev2` or `-n <project>-dev2`.

## Not seats

- **One-shot workers:** ad-hoc `fx` runs or headless scripts doing one isolated task outside the Herdr seat strip. (Interactive Antigravity `agy` and Grok Build `grok` tabs launched via `seat <role> <seat> --runtime agy|grok` ARE full Board-registered seats.)
- **Helpers:** short-lived subagents a seat calls, such as a scout, a drafter or an implementor.

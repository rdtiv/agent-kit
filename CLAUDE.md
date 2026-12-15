# agent-kit

This repository owns the Claude Code delegation kit installed into `~/.claude` (via `./install.sh`) and synced into downstream repos' `.claude/` directories (via `./sync-repo.sh`).

## Core Invariants

- **Installer & sync contract:** Never ask users to copy files by hand. Anything removed from this repo that older installs copied to `~/.claude` must be listed in `settings/retired.md`.
- **Generated artifact:** `setup-prompt.md` is generated from `settings/setup-prompt.template.md` and the repo files it includes. After editing any included file (`hooks/`, `settings/coordination-rule.md`, etc.), run `node build-setup-prompt.mjs` and verify `node build-setup-prompt.mjs --check`.
- **Check count contract:** `README.md` documents the exact `verify.sh` pass count; `./verify.sh` fails if `README.md` drifts from the real check count.
- **macOS compatibility:** `verify.sh`, `install.sh`, and `sync-repo.sh` must run on macOS `/bin/bash` 3.2 (avoid Bash 4+ features and apostrophes inside comments within `<(...)` process substitutions) and handle symlinked `TMPDIR` paths (like `/var` -> `/private/var`).

## Board (`scripts/board.mjs`, `scripts/machine-registry.mjs` & `scripts/board.py`)

`scripts/board.mjs` talks directly to the pinned `@vercel/board@0.81.0` SDK installed into `~/.claude/lib/board` (manifest and lockfile live in `scripts/board-runtime/`). `scripts/machine-registry.mjs` provides pure cross-platform (macOS, Linux, Windows) repository, worktree, CLI, and capability discovery for `register-machine` and `machines` on `fleet/machines`. `scripts/board.py` is a thin compatibility shim that resolves the seat name and delegates to `board.mjs`.

Do not violate these rules when editing or testing Board:

- **Never shell out to raw `vercel board post` or `reply`:** All writes (`checkin`, `status`, `--attach`, `checkout`, `register-machine`) go through `board.mjs` so root-card edits, label hygiene, and cross-machine continuity remain atomic.
- **Machine registry hygiene (`fleet/machines`):** `register-machine` upserts ONE durable root card per machine (`kind=machine`, `machine=<slug>`, `agent-kit.machine.v1` JSON) by editing in place without posting heartbeat replies. Never put credentials, tokens, userinfo from git remotes, or internal share/UNC paths on Board; declare abstract tags (e.g. `office-lan`, `file-servers`) in untracked local `~/.config/agent-kit/machine.json` or `--cap`.
- **Root-only labels:** `state`, `seat`, `machine`, `closed`, `handoff_att`, and `handoff_at` live ONLY on the thread root card, never on replies (Board label queries match any message in a thread).
- **Nested profile paths & safe local filenames:** `profileSlug` allows `@vercel/board@0.81.0` nested `/` profile paths (up to 128 chars, matching `PROFILE_NAME`), while `seatFileSlug` flattens `/` to `--` for local thread caches and handoff `.md` filenames so nested profiles never traverse directories or break `closed/` archiving.
- **Handoff attachment naming & sync metadata:** `status --attach` stamps `handoff_att` / `handoff_at` on the root card when the attachment basename matches `<seatFileSlug>.md`, and records `{ attId, at, sha256 }` in `~/dev/handoffs/<project>/board/<seatFileSlug>.handoff.json`. `fetch-handoff` uses that metadata to pull newer Board attachments even across clock skew while preserving unuploaded local edits (supporting `--stdout` to compare without touching disk and `--force` to replace local, rotating the prior copy to `.md.prev`).
- **Per-seat inbox (`board.py inbox`):** Resolves the seat's profile via `b.as(profile)` for `--unread`, `--mark-read <id>`, and blocking `--wait <dur>` (looping until `arrived`/`woke` and raising `board.py`'s subprocess timeout past `--wait`). Never combine `--wait` with `--unread`.
- **Hosted Vercel auth & transport:**
  - `parseVercelBoardUrl` routes `https://api.vercel.com/v1/messageboard/boards/<id>?teamId=<team>` through the SDK's `vercel()` backend using native `board({ id, team })`.
  - Explicit `BOARD_TOKEN` / `VERCEL_AUTH_TOKEN` / `VERCEL_OIDC_TOKEN` env tokens must never silently fall back to an ambient `vercel api` session.
  - The Keychain-only `vercel api -i` transport must parse `HTTP <status>` (no `/1.1` or `/2`, as emitted by `vercel@50.28.0+`) and pass `--scope <team>` so the CLI does not overwrite `teamId` with `config.currentTeam`.
  - Control requests are JSON; binary attachment upload/download stays on direct presigned `fetch`.
- **Fail-safe reads and fail-open exit:** Partial or failed thread lookups must never duplicate root cards, close donor threads, or overwrite local handoffs. Every `board.mjs` subcommand exits `0` on Board outages and prints what went wrong.
- **No throwaway channels:** `@vercel/board@0.81.0` has no channel-delete API, and deleting messages leaves `message removed` tombstones. Never invent ad-hoc test channels; use `--channel agent-kit-test` for live smoke tests.

## Verification Before Any PR

Run all checks locally before pushing:

```sh
node build-setup-prompt.mjs --check
./verify.sh
```

CI runs `.github/workflows/verify.yml` on both `ubuntu-latest` and `macos-latest` with Node 22 (executing all `verify.sh` checks plus the full `tests/board-sdk.test.mjs` suite including live `@vercel/board/backend-local` SQLite `local.db`).

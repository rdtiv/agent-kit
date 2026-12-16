"""Check a seat in and out on the team's Board, and post its status.

Compatibility shim over `board.mjs` (which talks directly to the @vercel/board SDK).
Resolves the calling Claude Code session's seat, project, and role via `seat.py`,
then delegates to `node <dir>/board.mjs`. Always exits 0 so Board trouble never
blocks a seat.

Usage: uv run python ~/.claude/scripts/board.py checkin
       uv run python ~/.claude/scripts/board.py status <working|paused|blocked|done|handoff> "<line>"
       uv run python ~/.claude/scripts/board.py checkout ["<line>"]
       uv run python ~/.claude/scripts/board.py fetch-handoff [--force] [--stdout]
       uv run python ~/.claude/scripts/board.py inbox [--unread] [--wait <dur>] [--after <cursor>] [--mark-read <id>] [--limit <n>] [--json]
       uv run python ~/.claude/scripts/board.py read [--channel <path>] [--label k=v] [--limit <n>] [--json]
       uv run python ~/.claude/scripts/board.py sweep [--channel <path>] [--older-than <dur>] [--done-older-than <dur>] [--include-cos] [--apply] [--json]
       uv run python ~/.claude/scripts/board.py register-machine [--channel fleet/machines] [--machine <name>] [--tier <tier>] [--root <dir>]... [--cap <tag>]... [--json]
       uv run python ~/.claude/scripts/board.py machines [--channel fleet/machines] [--repo <owner/repo|slug>] [--cap <tag>] [--os <os>] [--cli <name>] [--json]

Options: --channel <path>, --seat <name>, --attach <file>, --no-sync, --force, --stdout, --dry-run
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from seat import normalize_runtime, project_name, role_of, seat_name, session_record  # noqa: E402

COMMANDS = {
    "checkin",
    "status",
    "checkout",
    "fetch-handoff",
    "inbox",
    "read",
    "sweep",
    "register-machine",
    "machines",
}
NON_SEAT_COMMANDS = {"read", "sweep", "register-machine", "machines"}
VALUE_FLAGS = {
    "--channel",
    "--seat",
    "--project",
    "--role",
    "--runtime",
    "--launch-id",
    "--expect-launch",
    "--attach",
    "--id",
    "--limit",
    "--label",
    "--machine",
    "--tier",
    "--root",
    "--cap",
    "--repo",
    "--os",
    "--cli",
    "--wait",
    "--after",
    "--mark-read",
    "--older-than",
    "--done-older-than",
}


def has_flag(argv: list[str], flag: str) -> bool:
    prefix = f"{flag}="
    return any(a == flag or a.startswith(prefix) for a in argv)


def flag_value(argv: list[str], flag: str) -> str | None:
    prefix = f"{flag}="
    val: str | None = None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == flag and i + 1 < len(argv):
            val = argv[i + 1]
            i += 2
            continue
        if a.startswith(prefix):
            val = a[len(prefix) :]
        i += 1
    return val


def parse_wait_seconds(raw: str | None) -> float | None:
    if not raw:
        return None
    m = re.fullmatch(r"(\d+(?:\.\d+)?)(ms|s|m|h)?", raw.strip().lower())
    if not m:
        return None
    n = float(m.group(1))
    unit = m.group(2) or "s"
    mult = {"ms": 0.001, "s": 1.0, "m": 60.0, "h": 3600.0}[unit]
    secs = n * mult
    if secs <= 0 or secs > 24 * 3600:
        return None
    return secs


def find_subcommand(argv: list[str]) -> str | None:
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in VALUE_FLAGS:
            i += 2
            continue
        if a.startswith("-"):
            i += 1
            continue
        return a
    return None


def main() -> None:
    argv = sys.argv[1:]
    sub = find_subcommand(argv)
    if not argv or sub not in COMMANDS:
        print(__doc__.strip())
        return

    json_mode = "--json" in argv

    def emit_error(msg: str) -> None:
        if json_mode:
            print(json.dumps({"error": msg}))
        else:
            print(f"board: {msg}")

    node = shutil.which("node")
    script = Path(__file__).with_name("board.mjs")
    if not node:
        emit_error("node is not installed, cannot run board.mjs")
        return
    if not script.is_file():
        emit_error(f"{script} is missing (re-run ./install.sh)")
        return

    extra: list[str] = []
    # Cross-platform commands (macOS, Linux, Windows) must never invoke Unix `ps`
    # (via `seat.session_record`) or `git` before delegating to Node.
    if sub not in {"register-machine", "machines", "sweep"}:
        env_seat = os.environ.get("AGENT_KIT_SEAT", "").strip()
        env_role = os.environ.get("AGENT_KIT_ROLE", "").strip()
        flag_runtime = normalize_runtime(flag_value(argv, "--runtime"))
        env_runtime = normalize_runtime(os.environ.get("AGENT_KIT_RUNTIME"))
        effective_runtime = flag_runtime or env_runtime
        non_claude_env = bool(env_seat) and effective_runtime not in (None, "claude")

        rec = {} if non_claude_env else (session_record() or {})
        cwd = rec.get("cwd") or os.getcwd()
        project = project_name(cwd)

        if not has_flag(argv, "--project"):
            extra.extend(["--project", project])
        if not has_flag(argv, "--role"):
            role = (env_role if non_claude_env else (role_of(rec) or env_role)) or "session"
            extra.extend(["--role", role])
        if not has_flag(argv, "--runtime"):
            if env_runtime:
                extra.extend(["--runtime", env_runtime])
            elif rec:
                extra.extend(["--runtime", "claude"])
        if sub not in NON_SEAT_COMMANDS and not has_flag(argv, "--seat"):
            seat = env_seat if non_claude_env else ((seat_name(rec, project) if rec else None) or env_seat or None)
            if seat:
                extra.extend(["--seat", seat])

    timeout_s = 120.0 if sub == "sweep" else 45.0
    if sub == "inbox":
        wait_s = parse_wait_seconds(flag_value(argv, "--wait"))
        if wait_s is not None:
            timeout_s = max(45.0, wait_s + 30.0)

    try:
        r = subprocess.run([node, str(script), *argv, *extra], timeout=timeout_s)
        if r.returncode != 0:
            emit_error(f"board.mjs exited {r.returncode}")
    except subprocess.TimeoutExpired:
        emit_error(f"board.mjs did not answer within {int(timeout_s)} s")
    except OSError as exc:
        emit_error(f"could not start board.mjs: {exc}")


if __name__ == "__main__":
    main()

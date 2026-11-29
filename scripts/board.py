"""Check a seat in and out on the team's Board, and post its status.

Each repository has a channel, <repo>/status. A seat checks in when it starts:
the channel is made if it doesn't exist yet, the seat opens a thread of its own
with state=working, and the channel's latest threads are printed so the seat
sees what the others last reported. Later posts are replies in that thread, and
checking out closes it with state=off.

The board is the one BOARD_URL names, or the team BOARD_SCOPE names. When neither
is set and the login has more than one team, the Vercel CLI refuses to guess, and
this says so rather than failing the seat's start. Board trouble never stops a
seat: every command exits 0 and prints what went wrong.

Usage: uv run python ~/.claude/scripts/board.py checkin
       uv run python ~/.claude/scripts/board.py status <working|blocked|done|handoff> "<line>"
       uv run python ~/.claude/scripts/board.py checkout ["<line>"]
Options: --channel <path> (default <repo>/status), --seat <name> (default: this session's
seat), --dry-run (print, run nothing)

CLI behaviour relied on, from the Vercel CLI 68.0.0 docs (vercel.com/docs/board/cli-reference)
and a live test, both 2026-11-29: `channels create` leaves an existing channel as it is;
`post <message-id>` replies in that message's thread; `post --json` returns
{"message": {"id": ...}}; `label <id> k=v --as <profile>` changes a message the profile wrote.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from seat import HANDOFFS, project_name, role_of, seat_name, session_record  # noqa: E402

STATES = {"working", "blocked", "done", "handoff", "off"}


def board_args() -> list[str]:
    if os.environ.get("BOARD_URL"):
        return ["--url", os.environ["BOARD_URL"]]
    if os.environ.get("BOARD_SCOPE"):
        return ["--scope", os.environ["BOARD_SCOPE"]]
    return []


def vercel(args: list[str], dry: bool) -> tuple[int, str]:
    cmd = ["vercel", "board", *args, *board_args()]
    if dry:
        print("would run:", " ".join(cmd))
        return 0, "{}"
    if not shutil.which("vercel"):
        return 127, "the vercel CLI is not installed"
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    except subprocess.TimeoutExpired:
        return 124, "the vercel CLI did not answer within 30 s"
    return r.returncode, (r.stdout or r.stderr).strip()


def set_root_state(thread: str, seat: str, state: str, dry: bool) -> None:
    """Keep the seat's current state on its thread's first post, where a viewer lists it."""
    rc, out = vercel(["label", thread, f"state={state}", "--as", seat], dry)
    if rc != 0:
        print(f"board: could not update the thread's state: {out[:200]}")


def thread_file(project: str, seat: str) -> Path:
    return HANDOFFS / project / "board" / f"{seat}.json"


def read_thread(tf: Path) -> dict:
    try:
        known = json.loads(tf.read_text())
    except (OSError, ValueError):
        return {}
    return known if isinstance(known, dict) else {}


def message_id(out: str) -> str | None:
    try:
        msg = json.loads(out).get("message")
    except (ValueError, AttributeError):
        return None
    return msg.get("id") if isinstance(msg, dict) and isinstance(msg.get("id"), str) else None


def main() -> None:
    argv = sys.argv[1:]
    dry = "--dry-run" in argv
    argv = [a for a in argv if a != "--dry-run"]
    channel = None
    seat_override = None
    if "--seat" in argv:
        i = argv.index("--seat")
        seat_override = argv[i + 1] if i + 1 < len(argv) else None
        del argv[i:i + 2]
    if "--channel" in argv:
        i = argv.index("--channel")
        channel = argv[i + 1] if i + 1 < len(argv) else None
        del argv[i:i + 2]
    if not argv or argv[0] not in {"checkin", "status", "checkout"}:
        print(__doc__)
        return

    rec = session_record() or {}
    cwd = rec.get("cwd") or os.getcwd()
    project = project_name(cwd)
    seat = seat_override or (seat_name(rec, project) if rec else None)
    if not seat:
        print("board: this session has no seat name, so it does not check in. Run /rename <seat> first.")
        return
    channel = channel or f"{project}/status"
    tf = thread_file(project, seat)
    stamp = datetime.now().astimezone().strftime("%H:%M")
    if not board_args() and not dry:
        print("board: neither BOARD_URL nor BOARD_SCOPE is set; if the login has several teams, the post will be refused.")

    if argv[0] == "checkin":
        role = role_of(rec) or "session"
        rc, out = vercel(["channels", "create", channel], dry)
        if rc != 0:
            print(f"board: could not make {channel} ({out[:200]}); trying the post anyway")
        old = read_thread(tf).get("thread")
        if old:  # a thread left open by an earlier start (a crash, a /clear without checkout)
            set_root_state(old, seat, "off", dry)
        rc, out = vercel(["post", channel, f"[{seat}] checked in · {role} · {stamp}",
                          "--as", seat, "--label", "state=working", "--label", f"seat={seat}", "--json"], dry)
        if rc != 0:
            print(f"board: check-in failed: {out[:300]}")
            return
        msg_id = message_id(out)
        if msg_id and not dry:
            tf.parent.mkdir(parents=True, exist_ok=True)
            tf.write_text(json.dumps({"channel": channel, "thread": msg_id, "at": stamp}) + "\n")
        elif not dry:
            print("board: the check-in posted, but its id was not in the CLI's answer; status posts will start new threads")
        print(f"board: {seat} checked in on {channel}")
        rc, out = vercel(["read", channel, "--limit", "8"], dry)
        if rc == 0 and out:
            print(out)
        return

    known = read_thread(tf)
    target = known.get("thread") or channel
    if argv[0] == "status":
        state = argv[1] if len(argv) > 1 else ""
        line = argv[2] if len(argv) > 2 else ""
        if state not in STATES or not line:
            print(f"board: status needs a state ({', '.join(sorted(STATES))}) and a line")
            return
        rc, out = vercel(["post", target, f"[{seat}] {line}", "--as", seat, "--label", f"state={state}"], dry)
        print(f"board: {state} posted" if rc == 0 else f"board: post failed: {out[:300]}")
        if rc == 0 and known.get("thread"):
            set_root_state(known["thread"], seat, state, dry)
        return

    line = argv[1] if len(argv) > 1 else "checked out"
    rc, out = vercel(["post", target, f"[{seat}] {line} · {stamp}", "--as", seat, "--label", "state=off"], dry)
    if rc == 0:
        if known.get("thread"):
            set_root_state(known["thread"], seat, "off", dry)
        if not dry:
            tf.unlink(missing_ok=True)
        print(f"board: {seat} checked out")
    else:
        print(f"board: check-out failed: {out[:300]}")


if __name__ == "__main__":
    main()

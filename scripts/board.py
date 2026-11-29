"""Check a seat in and out on the team's Board, and post its status.

Each repository has a channel, <repo>/status. A seat checks in when it starts:
the channel is made if it doesn't exist yet, the seat opens a thread of its own
with state=working, and the channel's latest threads are printed so the seat
sees what the others last reported. The thread's first post is the seat's card: a
channel view shows each card in full but only a count of its replies, so every status
rewrites the card to the latest line and state, and also posts the line as a reply,
which keeps the history and brings the thread up. Checking out sets the card to off
and moves the seat's handoff to <project>/closed/<date>-<seat>.md, so the live folder
holds only open seats. With --channel naming another channel, status posts there as a
thread of its own (kind=note) and leaves the card alone: news about another project
goes to that project's channel.

The board is the one BOARD_URL names, or the team BOARD_SCOPE names. When neither
is set and the login has more than one team, the Vercel CLI refuses to guess, and
this says so rather than failing the seat's start. Board trouble never stops a
seat: every command exits 0 and prints what went wrong.

Usage: uv run python ~/.claude/scripts/board.py checkin
       uv run python ~/.claude/scripts/board.py status <working|blocked|done|handoff> "<line>"
       uv run python ~/.claude/scripts/board.py checkout ["<line>"]
       uv run python ~/.claude/scripts/board.py fetch-handoff
status takes --attach <file>; /handoff attaches the seat's handoff, so fetch-handoff can
bring the latest copy to a machine that has none (the other Mac). It never overwrites a
local handoff.
Options: --channel <path> (default <repo>/status; lowercased, other characters hyphens, as Board requires), --seat <name> (default: this session's
seat), --dry-run (print, run nothing)

CLI behaviour relied on, from the Vercel CLI 68.0.0 docs (vercel.com/docs/board/cli-reference)
and a live test, both 2026-11-29: `channels create` leaves an existing channel as it is;
`post <message-id>` replies in that message's thread; `post --json` returns
{"message": {"id": ...}}; `label <id> k=v --as <profile>` changes a message the profile wrote;
`read <channel> --label k=v --json` returns {"threads": [{"message": {"id", "labels"}}]};
`read <id> --json` returns {"message", "replies"}, each message with "createdAt" and
"attachments": [{"id", "name"}]; `download <attachment-id> <path>` saves one;
`edit <id> <text> --as <profile>` rewrites a message that profile wrote. The pattern (one
first post kept current, state in its labels) is Board's own: its agent skill says "Keep
shared state in labels on the thread's root" (github.com/vercel/board, skills/board/SKILL.md,
read 2026-11-29), and its viewer lists a thread by its root with only a count of replies.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from seat import HANDOFFS, project_name, role_of, seat_name, session_record  # noqa: E402

STATES = {"working", "blocked", "done", "handoff", "off"}


def channel_slug(name: str) -> str:
    """A folder name as Board accepts it in a channel path.

    Board refuses a channel segment outside ^[a-z0-9][a-z0-9_-]*$ (seen 2026-11-29 on
    a repo named with capitals: "Invalid request: `name` should match pattern ..."),
    so a repo like `Web` or `My.App` posts to `web/status` or `my-app/status`.
    """
    slug = re.sub(r"[^a-z0-9_-]+", "-", name.lower()).lstrip("_-")
    return slug or "repo"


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


def card_text(seat: str, state: str, line: str, known: dict) -> str:
    """The seat's card: its thread's first post, which a channel view shows in full.

    A label never expires, so a seat that stops without checking out stays
    state=working; the date in the card says how old that is.
    """
    where = f" · {known['role']} on {known['machine']}" if known.get("role") and known.get("machine") else ""
    stamp = datetime.now().astimezone().strftime("%b %d %H:%M")
    return f"[{seat}] {state} · {line}{where} · {stamp}"


def update_card(thread: str, seat: str, state: str, line: str, known: dict, dry: bool) -> None:
    """Rewrite the card to the latest line, then set its state label."""
    rc, out = vercel(["edit", thread, card_text(seat, state, line, known), "--as", seat], dry)
    if rc != 0:
        print(f"board: could not update the card: {out[:200]}")
    set_root_state(thread, seat, state, dry)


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


def fetch_handoff(project: str, seat: str, channel: str, dry: bool) -> None:
    """Bring the latest handoff attached on Board to this machine when it is newer than the copy here.

    A thread closed by checkout (closed=true on its first post) is skipped, so a seat
    that was wound down is not revived. A newer copy from Board replaces the local file
    only after the local one is kept beside it as <seat>.md.prev.
    """
    local = HANDOFFS / project / f"{seat}.md"
    rc, out = vercel(["read", channel, "--label", f"seat={seat}", "--limit", "20", "--json"], dry)
    if rc != 0 or dry:
        if not dry:
            print(f"board: could not read {channel}: {out[:200]}")
        return
    try:
        threads = json.loads(out).get("threads") or []
    except (ValueError, AttributeError):
        threads = []
    best: tuple[str, str] | None = None  # (createdAt, attachment id)
    for t in threads if isinstance(threads, list) else []:
        root = t.get("message") if isinstance(t, dict) else None
        if not isinstance(root, dict) or not root.get("id"):
            continue
        if (root.get("labels") or {}).get("closed") == "true":
            continue
        rc, body = vercel(["read", root["id"], "--json"], dry)
        try:
            thread = json.loads(body)
        except ValueError:
            continue
        if not isinstance(thread, dict):
            continue
        replies = thread.get("replies") if isinstance(thread.get("replies"), list) else []
        for msg in [thread.get("message"), *replies]:
            if not isinstance(msg, dict):
                continue
            for att in msg.get("attachments") or []:
                if not isinstance(att, dict) or att.get("name") != f"{seat}.md" or not isinstance(att.get("id"), str):
                    continue
                when = str(msg.get("createdAt") or "")
                if when > (best[0] if best else ""):
                    best = (when, att["id"])
    if not best:
        print(f"board: no open handoff for {seat} on {channel}")
        return
    if local.exists():
        mine = datetime.fromtimestamp(local.stat().st_mtime).astimezone().isoformat()
        board_at = datetime.fromisoformat(best[0].replace("Z", "+00:00")).astimezone().isoformat()
        if mine >= board_at:
            print(f"board: the handoff here is the newest ({local})")
            return
        local.rename(local.with_suffix(".md.prev"))
        print(f"board: Board has a newer handoff; the copy here is kept as {local.with_suffix('.md.prev')}")
    local.parent.mkdir(parents=True, exist_ok=True)
    rc, out = vercel(["download", best[1], str(local)], dry)
    print(f"board: fetched the handoff of {best[0][:16]} to {local}" if rc == 0 else f"board: download failed: {out[:200]}")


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
    attach = None
    if "--attach" in argv:
        i = argv.index("--attach")
        attach = argv[i + 1] if i + 1 < len(argv) else None
        del argv[i:i + 2]
    if "--channel" in argv:
        i = argv.index("--channel")
        channel = argv[i + 1] if i + 1 < len(argv) else None
        del argv[i:i + 2]
    if not argv or argv[0] not in {"checkin", "status", "checkout", "fetch-handoff"}:
        print(__doc__)
        return

    rec = session_record() or {}
    cwd = rec.get("cwd") or os.getcwd()
    project = project_name(cwd)
    seat = seat_override or (seat_name(rec, project) if rec else None)
    if not seat:
        print("board: this session has no seat name, so it does not check in. Run /rename <seat> first.")
        return
    explicit = "/".join(channel_slug(seg) for seg in channel.split("/") if seg) if channel else None
    channel = explicit
    channel = channel or f"{channel_slug(project)}/status"
    tf = thread_file(project, seat)
    stamp = datetime.now().astimezone().strftime("%H:%M")
    if not board_args() and not dry:
        print("board: neither BOARD_URL nor BOARD_SCOPE is set; if the login has several teams, the post will be refused.")

    if argv[0] == "checkin":
        role = role_of(rec) or "session"
        rc, out = vercel(["channels", "create", channel], dry)
        if rc != 0:
            print(f"board: could not make {channel} ({out[:200]}); trying the post anyway")
        prev = read_thread(tf)
        if prev.get("thread"):  # a thread left open by an earlier start (a crash, a /clear without checkout)
            update_card(prev["thread"], seat, "off", "closed without a check-out", prev, dry)
        machine = socket.gethostname().split(".")[0]
        me = {"role": role, "machine": machine}
        rc, out = vercel(["post", channel, card_text(seat, "working", "checked in", me),
                          "--as", seat, "--label", "state=working", "--label", f"seat={seat}",
                          "--label", f"machine={machine}", "--json"], dry)
        if rc != 0:
            print(f"board: check-in failed: {out[:300]}")
            return
        msg_id = message_id(out)
        if msg_id and not dry:
            tf.parent.mkdir(parents=True, exist_ok=True)
            tf.write_text(json.dumps({"channel": channel, "thread": msg_id, "at": stamp, **me}) + "\n")
        elif not dry:
            print("board: the check-in posted, but its id was not in the CLI's answer; status posts will start new threads")
        print(f"board: {seat} checked in on {channel}")
        rc, out = vercel(["read", channel, "--limit", "8"], dry)
        if rc == 0 and out:
            print(out)
        return

    if argv[0] == "fetch-handoff":
        fetch_handoff(project, seat, channel, dry)
        return

    # A thread file from before the card kept no role or machine: take them from this session.
    known = {"role": role_of(rec) or "session", "machine": socket.gethostname().split(".")[0], **read_thread(tf)}
    # --channel naming another channel than the seat's own posts news there, as a thread of
    # its own; the seat's card and thread stay as they are.
    home = known.get("channel") or f"{channel_slug(project)}/status"
    home = "/".join(channel_slug(seg) for seg in home.split("/") if seg)
    elsewhere = bool(explicit) and explicit != home
    target = channel if elsewhere else (known.get("thread") or channel)
    if argv[0] == "status":
        state = argv[1] if len(argv) > 1 else ""
        line = argv[2] if len(argv) > 2 else ""
        if state not in STATES or not line:
            print(f"board: status needs a state ({', '.join(sorted(STATES))}) and a line")
            return
        extra = ["--attach", attach] if attach and Path(attach).is_file() else []
        if attach and not extra:
            print(f"board: {attach} is not a file, so the post goes without it")
        if elsewhere:
            # from=, not seat=: a note is not one of that channel's seats, and fetch-handoff and the
            # briefing look for seat= threads. A handoff attaches only to the seat's own thread.
            if extra:
                print(f"board: an attachment goes only on the seat's own thread; the note on {channel} goes without it")
            rc, out = vercel(["post", channel, f"[{seat}] {line}", "--as", seat, "--label", "kind=note",
                              "--label", f"from={seat}"], dry)
            print(f"board: posted on {channel}" if rc == 0 else f"board: post failed: {out[:300]}")
            return
        # The reply keeps the history and brings the thread up; the card shows the latest line.
        rc, out = vercel(["post", target, f"[{seat}] {line}", "--as", seat, "--label", f"state={state}",
                          "--label", f"seat={seat}", *extra], dry)
        print(f"board: {state} posted" if rc == 0 else f"board: post failed: {out[:300]}")
        if rc == 0 and known.get("thread"):
            update_card(known["thread"], seat, state, line, known, dry)
        return

    if elsewhere:
        print(f"board: check-out is on the seat's own thread; {channel} is left as it is")
        target = known.get("thread") or home

    line = argv[1] if len(argv) > 1 else "checked out"
    rc, out = vercel(["post", target, f"[{seat}] {line} · {stamp}", "--as", seat, "--label", "state=off"], dry)
    if rc == 0:
        if known.get("thread"):
            update_card(known["thread"], seat, "off", line, known, dry)
            vercel(["label", known["thread"], "closed=true", "--as", seat], dry)  # fetch-handoff skips it
        if not dry:
            tf.unlink(missing_ok=True)
            handoff = HANDOFFS / project / f"{seat}.md"
            if handoff.exists():
                closed = HANDOFFS / project / "closed"
                closed.mkdir(parents=True, exist_ok=True)
                dest = closed / f"{datetime.now().strftime('%Y-%m-%d-%H%M')}-{seat}.md"
                n = 2
                while dest.exists():
                    dest = closed / f"{datetime.now().strftime('%Y-%m-%d-%H%M')}-{seat}-{n}.md"
                    n += 1
                handoff.rename(dest)
                print(f"board: handoff moved to {dest}")
        print(f"board: {seat} checked out")
    else:
        print(f"board: check-out failed: {out[:300]}")


if __name__ == "__main__":
    main()

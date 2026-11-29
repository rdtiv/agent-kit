"""Print this seat's name, project, handoff path and context figures.

Used by the /handoff and /ready commands so neither has to guess. It finds the
Claude Code session that ran it by walking up the parent processes to the one
with a record in ~/.claude/sessions, then reads that session's transcript.
It writes nothing.

Usage: uv run python ~/.claude/scripts/seat.py [--json]
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from fleet import WINDOW, find_transcripts, read_transcript  # noqa: E402

HOME = Path.home() / ".claude"
HANDOFFS = Path.home() / "dev" / "handoffs"


def session_record() -> dict | None:
    """The session record of the nearest ancestor process that is a Claude Code session."""
    pid = os.getppid()
    for _ in range(12):
        rec = HOME / "sessions" / f"{pid}.json"
        if rec.exists():
            try:
                return json.loads(rec.read_text())
            except ValueError:
                return None
        out = subprocess.run(["ps", "-o", "ppid=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
        if not out or out == "0":
            return None
        pid = int(out)
    return None


def project_name(cwd: str) -> str:
    """The main checkout's folder name, so every worktree of a repository shares one project.

    A worktree removed after its merge leaves the seat's cwd pointing nowhere, so walk up
    to the folder that still exists (a removed `.claude/worktrees/<x>` resolves to its
    main checkout) before asking git.
    """
    path = Path(cwd)
    if "/.claude/worktrees/" in cwd:
        path = Path(cwd.split("/.claude/worktrees/", 1)[0])
    while not path.exists() and path != path.parent:
        path = path.parent
    cwd = str(path)
    r = subprocess.run(
        ["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
        capture_output=True, text=True,
    )
    if r.returncode == 0 and r.stdout.strip():
        common = Path(r.stdout.strip())
        return (common.parent if common.name == ".git" else common).name
    return Path(cwd).name


def seat_name(rec: dict, project: str) -> str | None:
    """The seat's name: the one the owner gave it, or else one that follows from its role.

    A session started in a seat role (`claude --agent cos`, or a project whose settings
    say `"agent": "cos"`) without `-n` is `<project>-<role>`; the ops seat is just `ops`.
    A role is recognised by its charter in ~/.claude/charters/.
    """
    if rec.get("nameSource") == "user" and rec.get("name"):
        return rec["name"]
    role = rec.get("agent")
    if isinstance(role, str) and (HOME / "charters" / f"{role}.md").exists():
        return "ops" if role == "ops" else f"{project}-{role}"
    return None


def main() -> None:
    rec = session_record()
    if not rec:
        print("error: could not find the Claude Code session that ran this", file=sys.stderr)
        raise SystemExit(1)
    project = project_name(rec.get("cwd") or os.getcwd())
    name = seat_name(rec, project)
    main_t, _ = find_transcripts(rec["sessionId"])
    t = read_transcript(main_t) if main_t else {"context": 0, "turns": 0, "compactions": 0, "model": None, "effort": None}
    path = HANDOFFS / project / f"{name}.md" if name else None
    out = {
        "seat": name,
        "session_id": rec["sessionId"],
        "project": project,
        "handoff": str(path) if path else None,
        "handoff_exists": bool(path and path.exists()),
        "model": t["model"],
        "effort": t["effort"],
        "context_tokens": t["context"],
        "context_percent": round(100 * t["context"] / WINDOW, 1),
        "turns": t["turns"],
        "compactions": t["compactions"],
        "now": datetime.now().astimezone().strftime("%Y-%m-%d %H:%M %Z"),
    }
    if "--json" in sys.argv:
        print(json.dumps(out, indent=1))
        return
    for k, v in out.items():
        print(f"{k}: {v}")
    if not name:
        print("note: this session has no name and no seat role. Run /rename <seat> first.")


if __name__ == "__main__":
    main()

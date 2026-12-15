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
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from fleet import WINDOW, find_transcripts, read_transcript, window_for  # noqa: E402

HOME = Path.home() / ".claude"
HANDOFFS = Path.home() / "dev" / "handoffs"


def normalize_runtime(raw: str | None) -> str | None:
    s = (raw or "").strip().lower()
    if not s:
        return None
    if s in ("claude", "claude-code", "claudecode"):
        return "claude"
    if s in ("agy", "antigravity", "gemini", "gemini-cli"):
        return "gemini"
    if s in ("grok", "grok-build", "grokbuild"):
        return "grok"
    return s if re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,31}", s) else None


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
        try:
            out = subprocess.run(["ps", "-o", "ppid=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
        except OSError:
            return None
        if not out or out == "0":
            return None
        try:
            pid = int(out)
        except ValueError:
            return None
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
    try:
        r = subprocess.run(
            ["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
            capture_output=True, text=True,
        )
    except OSError:
        return Path(cwd).name
    if r.returncode == 0 and r.stdout.strip():
        common = Path(r.stdout.strip())
        return (common.parent if common.name == ".git" else common).name
    return Path(cwd).name


ROLE = re.compile(r"^[a-z][a-z0-9-]*$")


def role_of(rec: dict) -> str | None:
    """The seat role a session runs as, if any.

    `claude --agent <role>` puts it in the session record; a repo's default
    (`"agent": "<role>"` in .claude/settings.json) does not, so the transcript's
    `agent-setting` row is read too. A role is a name with a charter in
    ~/.claude/charters/, never the catalogue.
    """
    role = rec.get("agent")
    if not role:
        main_t, _ = find_transcripts(rec.get("sessionId", ""))
        if main_t:
            with main_t.open() as fh:
                for _, line in zip(range(50), fh):
                    if '"agent-setting"' in line:
                        try:
                            role = json.loads(line).get("agentSetting")
                        except ValueError:
                            role = None
                        break
    if not role and rec.get("cwd"):
        role = _settings_role(rec["cwd"])
    if not isinstance(role, str) or not ROLE.match(role) or role == "catalogue":
        return None
    return role if (HOME / "charters" / f"{role}.md").exists() else None


def _settings_role(cwd: str) -> str | None:
    """The default role a repo's .claude/settings.local.json or settings.json names."""
    here = Path(cwd)
    for folder in (here, *here.parents):
        for name in ("settings.local.json", "settings.json"):
            f = folder / ".claude" / name
            try:
                agent = json.loads(f.read_text()).get("agent")
            except (OSError, ValueError, AttributeError):
                continue
            if agent:
                return agent
        if (folder / ".git").exists():
            break
    return None


def _derived(rec: dict, project: str) -> str | None:
    role = role_of(rec)
    if not role:
        return None
    return "ops" if role == "ops" else f"{project}-{role}"


def seat_name(rec: dict, project: str, others: list[dict] | None = None) -> str | None:
    """The seat's name: the one the owner gave it, or else one that follows from its role.

    A session started in a seat role without `-n` is `<project>-<role>` (the ops seat is
    `ops`), but only while no other live session in the project already holds that name:
    two unnamed seats of one role would otherwise share a handoff. `others` is the list
    of other live session records to check; when it is None they are read from
    ~/.claude/sessions.
    """
    if rec.get("nameSource") == "user" and rec.get("name"):
        return rec["name"]
    name = _derived(rec, project)
    if not name:
        return None
    if others is None:
        others = live_sessions(exclude=rec.get("sessionId"))
    mine = rec.get("startedAt") or 0
    for o in others:
        if not o.get("cwd") or project_name(o["cwd"]) != project:
            continue
        if o.get("nameSource") == "user" and o.get("name"):
            if o["name"] == name:
                return None  # a name given with -n always wins
        elif _derived(o, project) == name and (o.get("startedAt") or 0) < mine:
            return None  # the older unnamed seat keeps the role's name
    return name


def live_sessions(exclude: str | None = None) -> list[dict]:
    """Every live session record on this machine, except the one named."""
    out = []
    for f in (HOME / "sessions").glob("*.json"):
        try:
            s = json.loads(f.read_text())
        except (OSError, ValueError):
            continue  # a session that ended while this ran
        pid = int(s.get("pid", 0) or 0)
        if s.get("sessionId") and s.get("sessionId") != exclude and pid > 0:
            try:
                os.kill(pid, 0)
            except OSError:
                continue
            out.append(s)
    return out


def seat_file_slug(seat: str | None) -> str:
    """Safe flat filename stem for a seat name (mirrors board.mjs seatFileSlug)."""
    s = re.sub(r"[\\/]+", "--", str(seat or "seat"))
    s = re.sub(r"\.\.+", "-", s)
    s = re.sub(r"^[.-]+|[.-]+$", "", s)
    return s or "seat"


def main() -> None:
    env_seat = os.environ.get("AGENT_KIT_SEAT", "").strip()
    env_role = os.environ.get("AGENT_KIT_ROLE", "").strip()
    env_runtime = normalize_runtime(os.environ.get("AGENT_KIT_RUNTIME"))
    non_claude_env = bool(env_seat) and env_runtime not in (None, "claude")

    rec = None if non_claude_env else session_record()
    if not rec:
        if not env_seat:
            print("error: could not find the Claude Code session that ran this", file=sys.stderr)
            raise SystemExit(1)
        project = project_name(os.getcwd())
        path = HANDOFFS / project / f"{seat_file_slug(env_seat)}.md"
        out = {
            "seat": env_seat,
            "role": env_role or None,
            "runtime": env_runtime,
            "session_id": None,
            "project": project,
            "handoff": str(path),
            "handoff_exists": bool(path.exists()),
            "model": None,
            "effort": None,
            "context_tokens": 0,
            "context_percent": 0.0,
            "turns": 0,
            "compactions": 0,
            "now": datetime.now().astimezone().strftime("%Y-%m-%d %H:%M %Z"),
        }
        if "--json" in sys.argv:
            print(json.dumps(out, indent=1))
            return
        for k, v in out.items():
            print(f"{k}: {v}")
        return

    project = project_name(rec.get("cwd") or os.getcwd())
    name = seat_name(rec, project)
    main_t, _ = find_transcripts(rec["sessionId"])
    t = read_transcript(main_t) if main_t else {"context": 0, "turns": 0, "compactions": 0, "model": None, "effort": None}
    path = HANDOFFS / project / f"{seat_file_slug(name)}.md" if name else None
    out = {
        "seat": name,
        "session_id": rec["sessionId"],
        "project": project,
        "handoff": str(path) if path else None,
        "handoff_exists": bool(path and path.exists()),
        "model": t["model"],
        "effort": t["effort"],
        "context_tokens": t["context"],
        "context_percent": round(100 * t["context"] / window_for(t["model"]), 1),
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
        print("note: this session has no seat name: no -n, and no seat role, or an older live seat")
        print("already holds the role's name. Run /rename <seat> first.")


if __name__ == "__main__":
    main()

"""Print the figures an executive briefing needs, for the /exec-briefing command.

For the repository the calling session is in: when the last briefing was, every
live session with its context level now and at the last briefing, how fast each
is filling, when each handoff was last written, and from GitHub what merged
since then and what is open. Everything is read from files Claude Code already
writes and from `gh`; no session is messaged. The `ask` column says which seats
the coordinator should then ask directly: those that worked in the last hour.

It writes nothing unless --stamp is given. --stamp records this moment and the
seats' context levels as the last briefing, in
~/dev/handoffs/<project>/briefings/<seat>.json.

Usage: uv run python ~/.claude/scripts/briefing.py [day] [--stamp]
  day      cover everything since midnight, not since the last briefing
  --stamp  record this briefing; run it after the briefing has been written
"""

from __future__ import annotations

import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from fleet import HOME, WINDOW, alive, find_transcripts, read_transcript, window_for  # noqa: E402
from seat import HANDOFFS, live_sessions, project_name, seat_file_slug, seat_name, session_record  # noqa: E402

FULL = 90.0  # percent of the window at which a seat should already have been cleared
KEEP = 100  # readings kept in the record
WARM = 60  # minutes; a seat quiet for longer has lost its cache and has nothing new to say


def run(cmd: list[str], cwd: str | None = None) -> str:
    r = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd)
    return r.stdout if r.returncode == 0 else ""


def repo_root(cwd: str) -> str:
    """The main checkout, so a session in a worktree reads the same repository."""
    out = run(["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]).strip()
    if not out:
        return cwd
    p = Path(out)
    return str(p.parent if p.name == ".git" else p)


def local(ts: str | None) -> datetime | None:
    if not ts:
        return None
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone()
    except ValueError:
        return None


def clock(d: datetime | None, now: datetime) -> str:
    if not d:
        return "-"
    return d.strftime("%H:%M") if d.date() == now.date() else d.strftime("%d %b %H:%M")


def seats(project: str) -> list[dict]:
    """Every live session whose working folder belongs to this project."""
    rows = []
    everyone = live_sessions()
    for f in sorted((HOME / "sessions").glob("*.json")):
        try:
            s = json.loads(f.read_text())
        except ValueError:
            continue
        cwd = str(s.get("cwd") or "")
        if not cwd or not alive(int(s.get("pid", 0) or 0)) or project_name(cwd) != project:
            continue
        main_t, subs = find_transcripts(s["sessionId"])
        t = read_transcript(main_t) if main_t else {"context": 0, "turns": 0, "compactions": 0, "model": None, "last": None}
        others = [o for o in everyone if o.get("sessionId") != s.get("sessionId")]
        name = seat_name(s, project, others) or s.get("name") or s["sessionId"][:8]
        handoff = HANDOFFS / project / f"{seat_file_slug(name)}.md"
        rows.append({
            "id": s["sessionId"], "name": name, "status": s.get("status"),
            "model": (t["model"] or "-").replace("claude-", ""),
            "context": t["context"], "pct": round(100 * t["context"] / window_for(t["model"]), 1),
            "compactions": t["compactions"], "turns": t["turns"], "subagents": len(subs),
            "last": t["last"],
            "handoff": datetime.fromtimestamp(handoff.stat().st_mtime).astimezone() if handoff.exists() else None,
        })
    return rows


def github(root: str, since: datetime) -> dict:
    """What merged since `since` and what is open, from GitHub. Empty where the repository has none."""
    out: dict = {"repo": None, "merged": [], "open": [], "commits": []}
    info = run(["gh", "repo", "view", "--json", "nameWithOwner,defaultBranchRef"], cwd=root)
    if not info:
        return out
    j = json.loads(info)
    out["repo"] = j["nameWithOwner"]
    branch = (j.get("defaultBranchRef") or {}).get("name") or "main"
    iso = since.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    merged = run(["gh", "pr", "list", "--state", "merged", "--limit", "200", "--search", f"merged:>={iso}",
                  "--json", "number,title,mergedAt"], cwd=root)
    for p in json.loads(merged or "[]"):
        at = local(p.get("mergedAt"))
        if at and at >= since:
            out["merged"].append({"number": p["number"], "title": p["title"], "at": at})
    out["merged"].sort(key=lambda p: p["at"])
    opened = run(["gh", "pr", "list", "--state", "open", "--limit", "100",
                  "--json", "number,title,headRefName,isDraft,updatedAt,reviewDecision,mergeStateStatus,statusCheckRollup"], cwd=root)
    for p in json.loads(opened or "[]"):
        checks = [(c.get("conclusion") or c.get("state") or c.get("status") or "").upper() for c in p.get("statusCheckRollup") or []]
        bad = sum(c in ("FAILURE", "ERROR", "CANCELLED", "TIMED_OUT") for c in checks)
        waiting = sum(c in ("", "PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED") for c in checks)
        state = "no checks" if not checks else f"{bad} failing" if bad else f"{waiting} running" if waiting else "checks green"
        out["open"].append({"number": p["number"], "title": p["title"], "branch": p["headRefName"], "draft": p["isDraft"],
                            "updated": local(p.get("updatedAt")), "checks": state, "merge": p.get("mergeStateStatus")})
    out["open"].sort(key=lambda p: p["number"])
    commits = run(["gh", "api", f"repos/{out['repo']}/commits?sha={branch}&since={iso}&per_page=100"], cwd=root)
    for c in json.loads(commits or "[]"):
        out["commits"].append({"at": local(c["commit"]["author"]["date"]), "line": c["commit"]["message"].split("\n")[0]})
    out["commits"].reverse()
    out["branch"] = branch
    return out


def main() -> None:
    args = sys.argv[1:]
    rec = session_record()
    if not rec:
        print("error: could not find the Claude Code session that ran this", file=sys.stderr)
        raise SystemExit(1)
    cwd = rec.get("cwd") or "."
    project, root = project_name(cwd), repo_root(cwd)
    seat = seat_name(rec, project)
    if not seat:
        print("error: this session has no seat name (no -n, no seat role, or an older live seat holds the role's name). Run /rename <seat> first.", file=sys.stderr)
        raise SystemExit(1)
    record = HANDOFFS / project / "briefings" / f"{seat_file_slug(seat)}.json"
    readings = json.loads(record.read_text())["readings"] if record.exists() else []
    now = datetime.now().astimezone()
    rows = seats(project)

    if "--stamp" in args:
        readings.append({"at": now.isoformat(timespec="seconds"),
                         "seats": {r["id"]: {"name": r["name"], "pct": r["pct"], "compactions": r["compactions"]} for r in rows}})
        record.parent.mkdir(parents=True, exist_ok=True)
        record.write_text(json.dumps({"readings": readings[-KEEP:]}, indent=1))
        print(f"recorded the briefing of {now:%Y-%m-%d %H:%M} in {record}")
        return

    last = readings[-1] if readings else None
    last_at = local(last["at"]) if last else None
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    since = midnight if ("day" in args or not last_at) else last_at
    print(f"seat: {seat}\nproject: {project}\nnow: {now:%Y-%m-%d %H:%M %Z}")
    print(f"last briefing: {clock(last_at, now) if last_at else 'none recorded'}")
    print(f"covering: since {clock(since, now)}" + ("" if last_at and since == last_at else " (midnight)"))

    print("\nSEATS (live sessions in this project; window is per model: 1,000,000 for Opus/Sonnet/Fable 5, 200,000 for Haiku/legacy)")
    print(f"{'seat':22} {'state':6} {'model':10} {'now %':>6} {'then %':>7} {'per hour':>9} {'full in':>8} {'cmp':>4} {'last active':>12} {'handoff written':>16}  ask")
    then = (last or {}).get("seats", {})
    hours = (now - last_at).total_seconds() / 3600 if last_at else 0
    empty = []
    for r in sorted(rows, key=lambda r: -r["pct"]):
        if not r["turns"]:
            empty.append(r["name"])
            continue
        prev = then.get(r["id"])
        was = rate = left = "-"
        if prev:
            was = f"{prev['pct']:.1f}"
            if r["compactions"] != prev["compactions"] or r["pct"] < prev["pct"]:
                rate = "compacted"
            elif hours >= 0.1:
                per = (r["pct"] - prev["pct"]) / hours
                rate = f"{per:+.1f}"
                if per >= 0.5 and r["pct"] < FULL:
                    left = f"{(FULL - r['pct']) / per:.1f} h"
        elif last:
            was = "new"
        active = local(r["last"])
        ask = "me" if r["id"] == rec["sessionId"] else "yes" if active and (now - active).total_seconds() <= WARM * 60 else "no"
        print(f"{r['name'][:22]:22} {str(r['status'])[:6]:6} {r['model'][:10]:10} {r['pct']:>6.1f} {was:>7} {rate:>9} {left:>8} "
              f"{r['compactions']:>4} {clock(active, now):>12} {clock(r['handoff'], now):>16}  {ask}")
    if empty:
        print(f"open with no turns yet: {', '.join(empty)}")
    gone = [v["name"] for k, v in then.items() if k not in {r["id"] for r in rows}]
    if gone:
        print(f"closed or cleared since the last briefing: {', '.join(gone)}")
    print(f"'full in' is the time to {FULL:.0f}% at the rate since the last briefing. 'cmp' is automatic compactions.")
    print(f"'ask' is yes for a seat that worked in the last {WARM} minutes. A seat quiet for longer has nothing new, and a message makes it re-read its whole conversation.")

    g = github(root, since)
    if not g["repo"]:
        print("\nGITHUB: no repository found from this folder")
        return
    print(f"\nMERGED since {clock(since, now)} ({g['repo']}): {len(g['merged'])} pull requests")
    for p in g["merged"]:
        print(f"  {clock(p['at'], now)}  #{p['number']}  {p['title']}")
    if not g["merged"]:
        print(f"COMMITS on {g['branch']} since {clock(since, now)}: {len(g['commits'])}")
        for c in g["commits"]:
            print(f"  {clock(c['at'], now)}  {c['line']}")
    print(f"\nOPEN pull requests: {len(g['open'])}")
    for p in g["open"]:
        print(f"  #{p['number']}  {'draft, ' if p['draft'] else ''}{p['checks']}, {str(p['merge']).lower()}, updated {clock(p['updated'], now)}  [{p['branch']}]  {p['title']}")


if __name__ == "__main__":
    main()

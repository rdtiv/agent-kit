"""First-turn token load of a repository's sessions and workers.

For each transcript whose first assistant turn falls after --since, take that turn's
input plus cache-creation plus cache-read tokens. Main transcripts are seats; files under
`subagents/` are workers, grouped by agent type. Seats are also split by start folder,
since a seat started in `app/` loads `app/CLAUDE.md` beside the root.

    uv run python ~/.claude/scripts/first_turn.py --since "2026-11-01 09:00" [--project <repo>]
"""

from __future__ import annotations

import argparse
import json
import statistics
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import sys
sys.path.insert(0, str(Path(__file__).parent))
from _project import repo_root, transcript_dirs  # noqa: E402


def first_turn(path: Path) -> tuple[datetime, int, str, str] | None:
    """Return (time, tokens, cwd, model) of the first assistant turn with usage."""
    cwd = ""
    with path.open() as fh:
        for line in fh:
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            cwd = row.get("cwd") or cwd
            msg = row.get("message") or {}
            usage = msg.get("usage")
            if row.get("type") != "assistant" or not usage:
                continue
            tokens = (
                usage.get("input_tokens", 0)
                + usage.get("cache_creation_input_tokens", 0)
                + usage.get("cache_read_input_tokens", 0)
            )
            if tokens == 0:
                continue
            ts = datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00"))
            return ts, tokens, cwd, msg.get("model", "")
    return None


def agent_type(path: Path) -> str:
    meta = path.with_suffix(".meta.json")
    if meta.exists():
        data = json.loads(meta.read_text())
        kind = data.get("agentType", "?")
        return f"{kind} ({data['model']})" if data.get("model") else kind
    return "?"


def show(label: str, values: list[int]) -> None:
    if values:
        print(f"  {label:<28} median {statistics.median(values):>9,.0f}  n={len(values)}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--since", required=True, help="local time, e.g. '2026-10-14 12:23'")
    ap.add_argument("--exclude", action="append", default=[], help="session id to leave out")
    ap.add_argument("--project", default=None, help="the repository (default: this one)")
    args = ap.parse_args()
    since = datetime.fromisoformat(args.since).astimezone().astimezone(timezone.utc)

    seats: dict[str, list[int]] = defaultdict(list)
    workers: dict[str, list[int]] = defaultdict(list)
    root = repo_root(args.project)
    for proj in transcript_dirs(root):
        for path in proj.rglob("*.jsonl"):
            if path.stat().st_mtime < since.timestamp():
                continue
            if any(x in str(path) for x in args.exclude):
                continue
            got = first_turn(path)
            if not got or got[0] < since:
                continue
            _, tokens, cwd, _ = got
            if "subagents" in path.parts:
                workers["all"].append(tokens)
                workers[agent_type(path)].append(tokens)
            else:
                try:
                    rel = Path(cwd).relative_to(root).parts if cwd else ()
                except ValueError:
                    rel = ()
                where = f"{rel[0]}/" if rel and rel[0] != ".claude" else "root"
                seats["all"].append(tokens)
                seats[where].append(tokens)

    print(f"First turns since {args.since} (local)")
    print("Seats:")
    for k in sorted(seats):
        show(k, seats[k])
    print("Workers:")
    for k in sorted(workers):
        show(k, workers[k])


if __name__ == "__main__":
    main()

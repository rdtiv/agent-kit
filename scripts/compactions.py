"""List a repository's seats' compactions since a date, marking those that followed a long idle gap.

Usage: uv run python ~/.claude/scripts/compactions.py [--project <repo>] [since, e.g. 2026-11-01]
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from _project import repo_root, transcript_dirs  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("since", nargs="?", default="1970-01-01", help="local date or time, e.g. '2026-11-01 09:00'")
ap.add_argument("--project", default=None, help="the repository (default: this one)")
args = ap.parse_args()
SINCE = datetime.fromisoformat(args.since).astimezone().astimezone(timezone.utc)


def ts(row: dict) -> datetime | None:
    t = row.get("timestamp")
    return datetime.fromisoformat(t.replace("Z", "+00:00")) if t else None


for proj in transcript_dirs(repo_root(args.project)):
    for path in proj.glob("*.jsonl"):
        title, last_turn = path.stem[:8], None
        for line in path.open():
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if row.get("type") == "custom-title":
                title = row.get("customTitle") or title
            if row.get("subtype") == "compact_boundary":
                when = ts(row)
                if when and when >= SINCE:
                    meta = row.get("compactMetadata") or {}
                    gap = (when - last_turn).total_seconds() / 60 if last_turn else -1
                    kind = "IDLE" if gap >= 50 else "full"
                    local = when.astimezone().strftime("%m-%d %H:%M")
                    print(
                        f"{local}\t{title:<14}\t{kind}\tgap {gap:5.0f} min\t"
                        f"{meta.get('trigger')}\t{meta.get('preTokens', 0):>9,} -> {meta.get('postTokens', 0):>7,}"
                    )
                continue
            if row.get("type") == "assistant" or row.get("subtype") == "turn_duration":
                last_turn = ts(row) or last_turn

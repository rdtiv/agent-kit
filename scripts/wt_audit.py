"""Dry run: list a repository's worktrees against the four checks before one is removed.

The four checks: the PR merged, the worktree's head is the merged head, the tree is
clean, and no ignored file exists only there. A worktree whose folder is already gone
is reported, not crashed on. It writes nothing.

Usage: uv run python ~/.claude/scripts/wt_audit.py [--project <repo>]
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from _project import repo_root  # noqa: E402

# Ignored paths that are build output, never someone's only copy of work.
REBUILDABLE = (
    "node_modules", ".next", "__pycache__", ".venv", ".turbo",
    "tsconfig.tsbuildinfo", ".pytest_cache", ".ruff_cache", "next-env.d.ts",
)


def run(*args: str, cwd: Path | str | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, cwd=cwd, capture_output=True, text=True)


def pull_requests(repo: Path) -> dict[str, list[dict]] | None:
    """Every PR by head branch, or None when gh cannot answer."""
    r = run("gh", "pr", "list", "--state", "all", "--limit", "1000",
            "--json", "number,state,headRefName,headRefOid,mergedAt", cwd=repo)
    if r.returncode != 0 or not r.stdout.strip():
        return None
    by_branch: dict[str, list[dict]] = {}
    for pr in json.loads(r.stdout):
        by_branch.setdefault(pr["headRefName"], []).append(pr)
    return by_branch


def worktrees(repo: Path) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    cur: dict[str, str] = {}
    for line in run("git", "worktree", "list", "--porcelain", cwd=repo).stdout.splitlines() + [""]:
        if not line:
            if cur:
                out.append(cur)
            cur = {}
            continue
        key, _, value = line.partition(" ")
        cur[key] = value or "true"
    return out


def status_of(prs: list[dict], head: str) -> str:
    opened = [p for p in prs if p["state"] == "OPEN"]
    merged = [p for p in prs if p["state"] == "MERGED"]
    if opened:
        return f"open PR #{opened[0]['number']}"
    if merged:
        last = max(merged, key=lambda p: p["mergedAt"])
        return f"merged #{last['number']}" + ("" if last["headRefOid"] == head else " BUT commits after merge")
    if prs:
        return f"closed #{prs[0]['number']} unmerged"
    return "no PR"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", default=None, help="the repository (default: this one)")
    args = ap.parse_args()
    repo = repo_root(args.project)
    by_branch = pull_requests(repo)
    if by_branch is None:
        print("note: gh could not list pull requests; every worktree shows as 'no PR'", file=sys.stderr)
        by_branch = {}

    rows: list[tuple[str, str, int, int, list[str]]] = []
    for w in worktrees(repo):
        path = Path(w["worktree"])
        if path == repo:
            continue
        branch = w.get("branch", "").removeprefix("refs/heads/")
        if "prunable" in w or not path.exists():
            rows.append(("folder already gone (prune it)", path.name, 0, 0, []))
            continue
        status = status_of(by_branch.get(branch, []), w.get("HEAD", ""))
        dirty = run("git", "status", "--porcelain", cwd=path).stdout.splitlines()
        ignored_lines = run(
            "git", "status", "--porcelain", "--ignored", "--untracked-files=normal", cwd=path
        ).stdout.splitlines()
        ignored = [
            ln[3:] for ln in ignored_lines
            if ln.startswith("!!") and not set(ln[3:].rstrip("/").split("/")) & set(REBUILDABLE)
        ]
        rows.append((status, path.name, len(dirty), len(ignored), ignored[:4]))

    for status, name, dirty, ignored, sample in sorted(rows):
        print(f"{status:32} {name:28} dirty={dirty:<3} ignored={ignored:<3} {sample}")
    safe = [r for r in rows if r[0].startswith("merged") and "BUT" not in r[0] and r[2] == 0 and r[3] == 0]
    print(f"\nTOTAL {len(rows)} | merged, clean, nothing ignored: {len(safe)}")
    print(Counter(r[0].split(" #")[0].split(" BUT")[0] for r in rows))


if __name__ == "__main__":
    main()

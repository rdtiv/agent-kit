"""Shared helpers for the ops scripts: which repository, and where its transcripts are."""

from __future__ import annotations

import subprocess
from pathlib import Path

PROJECTS = Path.home() / ".claude" / "projects"


def repo_root(path: str | None) -> Path:
    """The main checkout for a path (a worktree resolves to its main checkout)."""
    here = Path(path or ".").expanduser().resolve()
    r = subprocess.run(
        ["git", "-C", str(here), "rev-parse", "--path-format=absolute", "--git-common-dir"],
        capture_output=True, text=True,
    )
    if r.returncode == 0 and r.stdout.strip():
        common = Path(r.stdout.strip())
        return common.parent if common.name == ".git" else common
    return here


def transcript_dirs(repo: Path) -> list[Path]:
    """Claude Code's transcript folders for a repository and every folder under it."""
    prefix = str(repo).replace("/", "-").replace(".", "-")
    return sorted(p for p in PROJECTS.glob(prefix + "*") if p.is_dir())

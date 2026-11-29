"""Shared helpers for the ops scripts: which repository, and where its transcripts are."""

from __future__ import annotations

import json
import re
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


def encode(path: Path) -> str:
    """Claude Code's folder name for a working directory: every non-alphanumeric is '-'."""
    return re.sub(r"[^A-Za-z0-9]", "-", str(path))


def _cwd_of(folder: Path) -> str | None:
    """The working directory recorded in the folder's newest transcript."""
    for t in sorted(folder.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)[:1]:
        with t.open() as fh:
            for line in fh:
                try:
                    cwd = json.loads(line).get("cwd")
                except ValueError:
                    continue
                if cwd:
                    return cwd
    return None


def transcript_dirs(repo: Path) -> list[Path]:
    """Claude Code's transcript folders for a repository and every folder inside it.

    A prefix match alone would also take a sibling such as `app-admin` for `app`, so a
    folder is kept only when it is the repository's own, or its transcripts were
    recorded in a working directory inside the repository.
    """
    exact = encode(repo)
    root = str(repo)
    keep: list[Path] = []
    for folder in PROJECTS.glob(exact + "*"):
        if not folder.is_dir():
            continue
        if folder.name == exact:
            keep.append(folder)
            continue
        cwd = _cwd_of(folder)
        if cwd and (cwd == root or cwd.startswith(root + "/")):
            keep.append(folder)
    return sorted(keep)

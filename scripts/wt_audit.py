"""Dry run: classify a repository's worktrees by whether their PR merged and whether they hold anything not on GitHub.

The four checks before a worktree goes: the PR merged, the head matches, the tree is clean,
and no ignored file exists only there. It writes nothing.

Usage: uv run python ~/.claude/scripts/wt_audit.py [--project <repo>]
"""
import argparse, json, subprocess, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
from _project import repo_root  # noqa: E402
def run(*a, cwd=None):
    return subprocess.run(a, cwd=cwd, capture_output=True, text=True).stdout
ap = argparse.ArgumentParser(); ap.add_argument("--project", default=None); args = ap.parse_args()
repo = repo_root(args.project)
prs = json.loads(run("gh","pr","list","--state","all","--limit","1000","--json","number,state,headRefName,headRefOid,mergedAt", cwd=repo))
by_branch = {}
for p in prs: by_branch.setdefault(p["headRefName"], []).append(p)
wts, cur = [], {}
for line in run("git","worktree","list","--porcelain", cwd=repo).splitlines()+[""]:
    if not line:
        if cur: wts.append(cur); cur = {}
        continue
    k, _, v = line.partition(" "); cur[k] = v or True
rows = []
for w in wts:
    path = w["worktree"]
    if path == str(repo): continue
    br = str(w.get("branch","")).removeprefix("refs/heads/"); head = w.get("HEAD","")
    dirty = [l for l in run("git","status","--porcelain", cwd=path).splitlines()]
    ign = [l for l in run("git","status","--porcelain","--ignored","--untracked-files=normal", cwd=path).splitlines() if l.startswith("!!")]
    ign = [l[3:] for l in ign if not any(x in l for x in ("node_modules",".next","__pycache__",".venv",".turbo","tsconfig.tsbuildinfo",".pytest_cache",".ruff_cache","next-env.d.ts"))]
    p = by_branch.get(br, [])
    merged = [x for x in p if x["state"]=="MERGED"]
    openp = [x for x in p if x["state"]=="OPEN"]
    if openp: status = f"open PR #{openp[0]['number']}"
    elif merged:
        m = max(merged, key=lambda x: x["mergedAt"])
        status = f"merged #{m['number']}" + ("" if m["headRefOid"]==head else " BUT commits after merge")
    elif p: status = f"closed #{p[0]['number']} unmerged"
    else: status = "no PR"
    rows.append((status, Path(path).name, br, len(dirty), ign[:4], len(ign)))
from collections import Counter
for r in sorted(rows): print(f"{r[0]:32} {r[1]:28} dirty={r[3]:<3} ignored={r[5]:<3} {r[4]}")
safe = [r for r in rows if r[0].startswith("merged") and "BUT" not in r[0] and r[3]==0 and r[5]==0]
print("\nTOTAL", len(rows), "| merged, clean, nothing ignored:", len(safe))
print(Counter(r[0].split(" #")[0].split(" BUT")[0] for r in rows))

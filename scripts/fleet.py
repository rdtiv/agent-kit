"""Read-only fleet reading: every live Claude Code session on this machine with its
model, effort, context fill, compactions, and list-price cost, from files Claude Code
already writes (~/.claude/sessions/*.json and the session transcripts).

It writes nothing.
Usage: uv run python ~/.claude/scripts/fleet.py [--cwd-prefix ~/dev/<project>] [--json]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import time
from pathlib import Path

HOME = Path.home() / ".claude"

# List prices per million tokens, platform.claude.com/docs/en/about-claude/pricing, read 2026-10-12.
# (input, 5m cache write, 1h cache write, cache read, output)
PRICES: dict[str, tuple[float, float, float, float, float]] = {
    "claude-fable-5-1": (10.0, 12.5, 20.0, 0.25, 50.0),
    "claude-fable-5": (10.0, 12.5, 20.0, 1.0, 50.0),
    "claude-opus-5-5": (4.0, 5.0, 8.0, 0.20, 20.0),
    "claude-opus-5": (5.0, 6.25, 10.0, 0.50, 25.0),
    "claude-sonnet-5-5": (2.0, 2.5, 4.0, 0.10, 10.0),
    "claude-sonnet-5": (2.0, 2.5, 4.0, 0.20, 10.0),
    "claude-haiku-5-5": (0.10, 0.125, 0.20, 0.01, 0.50),
}
WINDOW = 1_000_000  # default for current 1M models; use window_for(model) per session
WINDOW_200K = 200_000
_LEGACY_200K = re.compile(r"(?:haiku|claude-3|claude-(?:sonnet|opus)-4-(?:0|1|5)\b)", re.IGNORECASE)


def window_for(model: str | None) -> int:
    """Context window in tokens for a given model identifier."""
    if not model:
        return WINDOW
    low = model.lower()
    if "[1m]" in low:
        return WINDOW
    if _LEGACY_200K.search(low):
        return WINDOW_200K
    return WINDOW


def alive(pid: int) -> bool:
    if pid <= 0:  # os.kill(0, 0) signals our own process group and would succeed
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def price(model: str, usage: dict) -> float:
    p = PRICES.get(model)
    if not p:
        return 0.0
    cc = usage.get("cache_creation") or {}
    w5 = cc.get("ephemeral_5m_input_tokens")
    w1 = cc.get("ephemeral_1h_input_tokens")
    if w5 is None and w1 is None:
        w5, w1 = usage.get("cache_creation_input_tokens", 0), 0
    return (
        usage.get("input_tokens", 0) * p[0]
        + (w5 or 0) * p[1]
        + (w1 or 0) * p[2]
        + usage.get("cache_read_input_tokens", 0) * p[3]
        + usage.get("output_tokens", 0) * p[4]
    ) / 1e6


def read_transcript(path: Path) -> dict:
    """One pass over a transcript: last main-thread context, totals by model, compactions."""
    out = {"context": 0, "model": None, "effort": None, "advisor": None, "turns": 0,
           "compactions": 0, "pre_tokens": [], "cost": 0.0, "tokens": 0, "by_model": {}, "last": None}
    calls: dict[str, tuple[str, dict]] = {}
    try:
        fh = path.open()
    except OSError:
        return out
    with fh:
        for line in fh:
            if '"compact_boundary"' in line:
                try:
                    c = json.loads(line)
                except ValueError:
                    c = {}
                if c.get("type") == "system" and c.get("subtype") == "compact_boundary":
                    out["compactions"] += 1
                    out["pre_tokens"].append((c.get("compactMetadata") or {}).get("preTokens"))
                    continue
            if '"type":"assistant"' not in line:
                continue
            try:
                r = json.loads(line)
            except ValueError:
                continue
            m = r.get("message") or {}
            u = m.get("usage") or {}
            model = m.get("model") or ""
            if not u or model.startswith("<"):
                continue
            ctx = u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0) + u.get("cache_creation_input_tokens", 0)
            if not r.get("isSidechain"):
                out.update(context=ctx, model=model, effort=r.get("effort"),
                           advisor=r.get("advisorModel"), last=r.get("timestamp"))
            # A response is written once per content block; keep the copy with the most output.
            key = r.get("requestId") or m.get("id") or r.get("uuid")
            prev = calls.get(key)
            if prev is None or u.get("output_tokens", 0) >= prev[1].get("output_tokens", 0):
                calls[key] = (model, u)
    for model, u in calls.values():
        out["turns"] += 1
        its = u.get("iterations") or []
        # With iterations present, the executor's own share is the "message" entries.
        own = [it for it in its if it.get("type") == "message"] or [u]
        for part in own:
            c = price(model, part)
            t = (part.get("input_tokens", 0) + part.get("cache_read_input_tokens", 0)
                 + part.get("cache_creation_input_tokens", 0) + part.get("output_tokens", 0))
            out["cost"] += c
            out["tokens"] += t
            b = out["by_model"].setdefault(model, [0, 0.0, 0])
            b[0] += t
            b[1] += c
            b[2] += 1
        for it in its:
            if it.get("type") != "advisor_message":
                continue
            im = it.get("model") or "advisor"
            ic = price(im, it)
            out["cost"] += ic
            ab = out["by_model"].setdefault(im + " (advisor)", [0, 0.0, 0])
            ab[0] += (it.get("input_tokens", 0) + it.get("cache_read_input_tokens", 0)
                      + it.get("cache_creation_input_tokens", 0) + it.get("output_tokens", 0))
            ab[1] += ic
            ab[2] += 1
    return out


def find_transcripts(session_id: str) -> tuple[Path | None, list[Path]]:
    main = next(iter((HOME / "projects").glob(f"*/{session_id}.jsonl")), None)
    subs = [p for d in (HOME / "projects").glob(f"*/{session_id}/subagents") for p in d.rglob("*.jsonl")]
    return main, subs


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cwd-prefix", default="")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    rows = []
    for f in sorted((HOME / "sessions").glob("*.json")):
        try:
            s = json.loads(f.read_text())
        except ValueError:
            continue
        if not s.get("sessionId") or not s.get("cwd"):
            continue
        if not alive(int(s.get("pid", 0) or 0)) or not str(s.get("cwd", "")).startswith(args.cwd_prefix):
            continue
        main_t, subs = find_transcripts(s["sessionId"])
        t = read_transcript(main_t) if main_t else read_transcript(Path("/nonexistent"))
        sub_cost = sub_tok = 0.0
        for sp in subs:
            st = read_transcript(sp)
            sub_cost += st["cost"]
            sub_tok += st["tokens"]
            for k, v in st["by_model"].items():
                b = t["by_model"].setdefault(k + " (subagents)", [0, 0.0, 0])
                b[0] += v[0]
                b[1] += v[1]
                b[2] += v[2]
        rows.append({
            "name": s.get("name") or s["sessionId"][:8],
            "status": s.get("status"),
            "cwd": s.get("cwd"),
            "former": [n.get("name") for n in s.get("formerNames", [])],
            "age_h": round((time.time() * 1000 - s.get("startedAt", 0)) / 3.6e6, 1),
            "model": t["model"], "effort": t["effort"], "advisor": t["advisor"],
            "context": t["context"], "pct": round(100 * t["context"] / window_for(t["model"]), 1),
            "compactions": t["compactions"], "pre_tokens": t["pre_tokens"], "turns": t["turns"],
            "cost_main": round(t["cost"], 2), "cost_subagents": round(sub_cost, 2),
            "subagents": len(subs), "tokens_main": t["tokens"], "tokens_subagents": int(sub_tok),
            "by_model": {k: [v[0], round(v[1], 2), v[2]] for k, v in t["by_model"].items()},
        })
    if args.json:
        print(json.dumps(rows, indent=1))
        return
    print(f"{'session':28} {'status':6} {'model':18} {'effort':6} {'ctx':>8} {'%':>5} {'cmp':>3} {'turns':>6} {'main $':>9} {'subs $':>8} {'subs':>4} {'age h':>6}")
    for r in sorted(rows, key=lambda r: -r["pct"]):
        print(f"{r['name'][:28]:28} {str(r['status'])[:6]:6} {str(r['model'] or '-').replace('claude-', '')[:18]:18} {str(r['effort'] or '-'):6} "
              f"{r['context']:>8,} {r['pct']:>5} {r['compactions']:>3} {r['turns']:>6} {r['cost_main']:>9,.2f} {r['cost_subagents']:>8,.2f} {r['subagents']:>4} {r['age_h']:>6}")


if __name__ == "__main__":
    main()

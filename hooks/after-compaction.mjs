#!/usr/bin/env node
// SessionStart (matcher "compact"): after a compaction, point the seat back at its
// handoff and its charter. A summary keeps the gist and drops the rules, and most
// compactions happen while a seat sits idle, so the next turn starts from less than
// the seat had. Plain stdout on SessionStart is added to the session as context.
// Fails open: any problem prints nothing and exits 0.
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {
  process.exit(0);
}
// A synced repo's cloud session has no ~/.claude install: pointing it at missing
// files would only cost it turns, so say nothing there.
if (!existsSync(join(homedir(), ".claude", "scripts", "seat.py"))) process.exit(0);

const role = typeof input.agent_type === "string" && /^[a-z][a-z0-9-]*$/.test(input.agent_type)
  ? input.agent_type
  : null;
const lines = [
  "Context was just compacted. Before the next step:",
  "1. Run `uv run python ~/.claude/scripts/seat.py` and re-read the handoff it names, if one exists.",
  role
    ? `2. Re-read your charter, ~/.claude/charters/${role}.md.`
    : "2. If this session runs in a seat role, re-read its charter in ~/.claude/charters/.",
  "3. Re-read the project's rules before acting on anything the summary says is next.",
];
process.stdout.write(lines.join("\n") + "\n");

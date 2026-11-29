#!/usr/bin/env node
// Stop: remind a seat, once an hour at most, to post its progress to Board.
//
// It speaks only when all of these hold:
//   - the session runs in a seat role (agent_type has a charter in ~/.claude/charters);
//   - since its last `board.py` call, the seat did real work: an Edit, a Write, a
//     NotebookEdit, or a shell `git commit`, `git push` or `gh pr create`;
//   - it has not been reminded in the last hour;
//   - this stop was not itself caused by a stop hook (no loops).
// Then it asks Claude to post one status line before stopping. Anything unexpected
// (no transcript, odd input) and it stays silent: it never blocks a seat on its own error.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HOUR = 60 * 60 * 1000;
const REAL_WORK = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
const REAL_SHELL = /\b(git\s+commit|git\s+push|gh\s+pr\s+create)\b/;

function quiet() {
  process.exit(0);
}

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {
  quiet();
}
if (input.stop_hook_active) quiet();
const role = typeof input.agent_type === "string" && /^[a-z][a-z0-9-]*$/.test(input.agent_type) ? input.agent_type : null;
const kit = join(homedir(), ".claude");
if (!role || !existsSync(join(kit, "charters", `${role}.md`)) || role === "catalogue") quiet();
if (!input.transcript_path || !input.session_id || !/^[A-Za-z0-9-]+$/.test(input.session_id)) quiet();

let lines;
try {
  lines = readFileSync(input.transcript_path, "utf8").trimEnd().split("\n");
} catch {
  quiet();
}

// Walk back from the end to the last board.py call, counting real work on the way.
let work = 0;
for (let i = lines.length - 1; i >= 0; i--) {
  let row;
  try {
    row = JSON.parse(lines[i]);
  } catch {
    continue;
  }
  const content = row?.message?.content;
  if (row?.type !== "assistant" || !Array.isArray(content)) continue;
  let posted = false;
  for (const part of content) {
    if (part?.type !== "tool_use") continue;
    const cmd = typeof part.input?.command === "string" ? part.input.command : "";
    if (/board\.py\s+status\b/.test(cmd) && !/\bgit\b/.test(cmd)) posted = true;
    else if (REAL_WORK.has(part.name) || (part.name === "Bash" && REAL_SHELL.test(cmd))) work++;
  }
  if (posted) break;
}
if (work === 0) quiet();

const stateDir = join(kit, "state", "board-reminder");
const stateFile = join(stateDir, `${input.session_id}.json`);
try {
  const last = JSON.parse(readFileSync(stateFile, "utf8")).at;
  if (Date.now() - last < HOUR) quiet();
} catch {
  // never reminded: go on
}
try {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ at: Date.now() }) + "\n");
} catch {
  quiet();
}

process.stdout.write(JSON.stringify({
  decision: "block",
  reason:
    "You did real work since your last Board post. Post one line on where it stands before you stop: " +
    "`uv run python ~/.claude/scripts/board.py status <working|blocked|done> \"<what changed>\"`. " +
    "This reminder comes at most once an hour.",
}) + "\n");

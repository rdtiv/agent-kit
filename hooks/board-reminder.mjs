#!/usr/bin/env node
// Stop: remind a seat, once an hour at most, to post its progress to Board.
//
// It speaks only when all of these hold:
//   - Board is configured (BOARD_URL, BOARD_SCOPE, BOARD_TOKEN, VERCEL_AUTH_TOKEN,
//     or a Vercel CLI auth file exists) and reminders are not disabled;
//   - the session runs in a seat role (agent_type has a charter in ~/.claude/charters);
//   - it has not been reminded in the last hour (checked before reading the transcript);
//   - since its last Board write (`board.py`/`board.mjs` status or checkout, or direct
//     `vercel board`/`vb` post, reply, edit, or mutating `tasks` subcommand), the seat did
//     real work: an Edit, Write, NotebookEdit, MultiEdit, or shell `git commit`, `git push`,
//     or `gh pr create` — or, for `cos`, team/PR orchestration (`herdr` mutating commands,
//     `gh pr merge|close|reopen|ready|review|comment`, `gh run rerun`, `gh workflow run`,
//     `git merge`);
//   - this stop was not itself caused by a stop hook (no loops).
// Anything unexpected (no transcript, odd input) and it stays silent: fail-open.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HOUR = 60 * 60 * 1000;
const REAL_WORK = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);
const REAL_SHELL = /\b(git\s+commit|git\s+push|gh\s+pr\s+create)\b/;
const COS_SHELL =
  /\b(?:herdr\s+(?:tab\s+(?:create|close)|pane\s+(?:run|send|close|kill)|send|msg|message)\b|gh\s+(?:-R\s+\S+\s+)?pr\s+(?:merge|close|reopen|ready|review|comment)\b|gh\s+(?:-R\s+\S+\s+)?(?:run\s+rerun|workflow\s+run)\b|git\s+(?:-[Cc]\s+\S+\s+)*merge(?:\s|$))/;
const BOARD_POST =
  /\b(?:board\.(?:py|mjs)\s+(?:status|checkout)|(?:vercel\s+board|vb)(?:\s+--?[a-z0-9-]+(?:=\S+|\s+(?!-)\S+)?)*\s+(?:post|reply|edit|tasks\s+(?:create|claim|run|renew|release|complete|fail|block|unblock|reopen|assign|needs|cancel)))\b/;

function quiet() {
  process.exit(0);
}

function scrubQuotes(s) {
  return s.replace(/"(?:\\.|[^"\\])*"/g, " ").replace(/'[^']*'/g, " ");
}

function boardConfigured(home) {
  if (process.env.BOARD_REMINDER === "0" || process.env.AGENT_KIT_NO_BOARD === "1") {
    return false;
  }
  if (
    process.env.BOARD_URL?.trim() ||
    process.env.BOARD_SCOPE?.trim() ||
    process.env.BOARD_TOKEN?.trim() ||
    process.env.VERCEL_AUTH_TOKEN?.trim()
  ) {
    return true;
  }
  const authPaths = [
    process.env.XDG_DATA_HOME ? join(process.env.XDG_DATA_HOME, "com.vercel.cli", "auth.json") : null,
    process.env.APPDATA ? join(process.env.APPDATA, "com.vercel.cli", "Data", "auth.json") : null,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "com.vercel.cli", "Data", "auth.json") : null,
    join(home, "Library", "Application Support", "com.vercel.cli", "auth.json"),
    join(home, ".local", "share", "com.vercel.cli", "auth.json"),
    join(home, ".config", "com.vercel.cli", "auth.json"),
  ].filter(Boolean);
  return authPaths.some((p) => existsSync(p));
}

// Grok Build scans Claude settings.json hooks; its Stop event is passive and uses a different payload.
// Check before reading stdin so an open pipe never stalls Grok teardown.
if (process.env.GROK_HOOK_EVENT) quiet();

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {
  quiet();
}
if (input.stop_hook_active) quiet();

const home = homedir();
if (!boardConfigured(home)) quiet();

const role =
  typeof input.agent_type === "string" && /^[a-z][a-z0-9-]*$/.test(input.agent_type)
    ? input.agent_type
    : null;
const kit = join(home, ".claude");
if (!role || !existsSync(join(kit, "charters", `${role}.md`)) || role === "catalogue") quiet();
if (!input.transcript_path || !input.session_id || !/^[A-Za-z0-9-]+$/.test(input.session_id)) quiet();

// Check the 1-hour cooldown BEFORE reading and parsing the transcript.
const stateDir = join(kit, "state", "board-reminder");
const stateFile = join(stateDir, `${input.session_id}.json`);
try {
  const last = JSON.parse(readFileSync(stateFile, "utf8")).at;
  if (typeof last === "number" && Date.now() - last < HOUR) quiet();
} catch {
  // never reminded: go on
}

let lines;
try {
  lines = readFileSync(input.transcript_path, "utf8").trimEnd().split("\n");
} catch {
  quiet();
}

// Walk back from the end to the last board status/checkout call, counting real work on the way.
let work = 0;
let posted = false;
for (let i = lines.length - 1; i >= 0 && !posted; i--) {
  let row;
  try {
    row = JSON.parse(lines[i]);
  } catch {
    continue;
  }
  const content = row?.message?.content;
  if (row?.type !== "assistant" || !Array.isArray(content)) continue;

  for (let j = content.length - 1; j >= 0 && !posted; j--) {
    const part = content[j];
    if (part?.type !== "tool_use") continue;
    if (REAL_WORK.has(part.name)) {
      work++;
      continue;
    }
    if (part.name !== "Bash") continue;
    const cmd = typeof part.input?.command === "string" ? part.input.command : "";
    const segs = scrubQuotes(cmd).split(/(?:&&|\|\||;|\n)/);
    for (let k = segs.length - 1; k >= 0; k--) {
      const scrubbed = segs[k];
      if (BOARD_POST.test(scrubbed)) {
        posted = true;
        break;
      }
      if (REAL_SHELL.test(scrubbed) || (role === "cos" && COS_SHELL.test(scrubbed))) {
        work++;
      }
    }
  }
}
if (work === 0) quiet();

try {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ at: Date.now() }) + "\n");
} catch {
  quiet();
}

const reason =
  role === "cos"
    ? "You coordinated team or PR work since your last Board post. Update your status card before you stop: " +
      "`uv run python ~/.claude/scripts/board.py status <working|paused|blocked|done> \"State: <headline> | Active: <seats or none> | Next: <next> | Waiting: <owner or none>\"`. " +
      "This reminder comes at most once an hour."
    : "You did real work since your last Board post. Post one line on where it stands before you stop: " +
      "`uv run python ~/.claude/scripts/board.py status <working|paused|blocked|done> \"<what changed>\"`. " +
      "This reminder comes at most once an hour.";

process.stdout.write(
  JSON.stringify({
    decision: "block",
    reason,
  }) + "\n",
);

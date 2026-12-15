#!/usr/bin/env node
// SessionEnd hook for non-Claude interactive runtimes that support it (Grok Build `grok`).
//
// Installed globally into ~/.grok/hooks/agent-kit.json.
// Closes the seat's open Board thread with `--if-open` (idempotent alongside
// `seat-launch.mjs`'s exit trap). Silent no-op when AGENT_KIT_SEAT is not set.
// Always fail-open (exits 0 on any error).
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const VALID_SEAT = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,127}$/;
const VALID_ROLE = /^[a-z][a-z0-9-]{0,31}$/;
const VALID_LAUNCH_ID = /^[A-Za-z0-9_-]{1,64}$/;

function quiet() {
  process.exit(0);
}

function isSubagentPayload(input) {
  if (!input || typeof input !== "object") return false;
  if (input.subagentType || input.subagent_type) return true;
  if (
    typeof input.rootConversationId === "string" &&
    typeof input.conversationId === "string" &&
    input.rootConversationId &&
    input.conversationId &&
    input.rootConversationId !== input.conversationId
  ) {
    return true;
  }
  return false;
}

function normalizeRuntime(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (s === "agy" || s === "antigravity" || s === "gemini" || s === "gemini-cli") return "gemini";
  if (s === "grok" || s === "grok-build" || s === "grokbuild") return "grok";
  if (s === "claude" || s === "claude-code" || s === "claudecode") return "claude";
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(s) ? s : "";
}

function readStdinJson(timeoutMs = 150) {
  if (process.stdin.isTTY) return Promise.resolve({});
  return new Promise((resolve) => {
    let raw = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.pause();
      try {
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      raw += chunk;
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
}

const input = await readStdinJson();
if (isSubagentPayload(input)) quiet();

const seat = String(process.env.AGENT_KIT_SEAT || "").trim();
if (!seat || !VALID_SEAT.test(seat) || process.env.AGENT_KIT_NO_BOARD === "1") quiet();

const rawRole = String(process.env.AGENT_KIT_ROLE || "").trim().toLowerCase();
const role = VALID_ROLE.test(rawRole) ? rawRole : "session";
const rawLaunchId = String(process.env.AGENT_KIT_LAUNCH_ID || "").trim();
const launchId = VALID_LAUNCH_ID.test(rawLaunchId) ? rawLaunchId : "";
const runtime = normalizeRuntime(process.env.AGENT_KIT_RUNTIME) || "grok";

function resolveCwd() {
  const candidates = [
    input?.cwd,
    input?.workspaceRoot,
    process.env.GROK_WORKSPACE_ROOT,
    process.cwd(),
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim() && existsSync(c)) {
      try {
        if (statSync(c).isDirectory()) return c;
      } catch {
        // try next
      }
    }
  }
  return process.cwd();
}

const boardScript = process.env.AGENT_KIT_BOARD_MJS || join(homedir(), ".claude", "scripts", "board.mjs");
if (!existsSync(boardScript)) quiet();

const args = [
  boardScript,
  "checkout",
  "session closed",
  "--if-open",
  "--keep-handoff",
  "--seat",
  seat,
  "--role",
  role,
  "--runtime",
  runtime,
  ...(launchId ? ["--expect-launch", launchId] : []),
  ...(role === "ops" ? ["--channel", "agent-kit/status"] : []),
];

try {
  spawnSync(process.execPath, args, {
    cwd: resolveCwd(),
    env: process.env,
    stdio: "ignore",
    timeout: 10_000,
  });
} catch {
  // Fail-open.
}

#!/usr/bin/env node
// SessionEnd hook for non-Claude interactive runtimes that support it (Grok Build `grok`).
//
// Installed globally into ~/.grok/hooks/agent-kit.json (verified 2026-12-15:
// https://docs.grok.com/build/features/hooks).
//
// Coordinates with `seat-launch.mjs`:
//   - When launched via `seat --runtime grok`, `seat-launch.mjs` exposes an OS-lifetime loopback
//     liveness socket (`AGENT_KIT_LAUNCHER_PORT`, or process start stamp fallback
//     `AGENT_KIT_LAUNCHER_PID` + `AGENT_KIT_LAUNCHER_START`) and owns single-shot
//     `board.mjs checkout` on process exit (and archives local handoff).
//     Skipping here while that parent launcher is alive prevents duplicate "session closed"
//     replies on `/exit` and avoids closing the thread mid-pane on `/clear`.
//   - Falls back to `board.mjs checkout --if-open --keep-handoff` when launched directly without
//     `seat-launch.mjs`, or after a SIGKILLed launcher (guarded by atomic CAS on `launch_id` +
//     `closed` whenever `AGENT_KIT_LAUNCH_ID` is set), even if the local thread cache went missing.
//   - Silent no-op when AGENT_KIT_SEAT is not set. Always fail-open (exits 0 on any error).
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createConnection } from "node:net";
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
const hasLaunchIdEnv = Object.prototype.hasOwnProperty.call(process.env, "AGENT_KIT_LAUNCH_ID");
const rawLaunchId = hasLaunchIdEnv ? String(process.env.AGENT_KIT_LAUNCH_ID).trim() : "";
// Fail closed on any supplied launch ID (including empty/whitespace-only) that is invalid,
// instead of silently dropping --expect-launch and running an unguarded checkout.
if (hasLaunchIdEnv && !VALID_LAUNCH_ID.test(rawLaunchId)) quiet();
const launchId = hasLaunchIdEnv ? rawLaunchId : "";
const runtime = normalizeRuntime(process.env.AGENT_KIT_RUNTIME) || "grok";

function probeLauncherPort(port, expectedLaunchId, timeoutMs = 200) {
  return new Promise((resolvePromise) => {
    let done = false;
    let raw = "";
    const finish = (ok) => {
      if (done) return;
      done = true;
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
      resolvePromise(ok);
    };
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on("data", (chunk) => {
      raw += chunk;
      if (raw.includes("\n") || raw.length >= 128) {
        const token = raw.split(/\r?\n/, 1)[0].trim();
        finish(Boolean(token && (!expectedLaunchId || token === expectedLaunchId)));
      }
    });
    socket.on("end", () => {
      const token = raw.split(/\r?\n/, 1)[0].trim();
      finish(Boolean(token && (!expectedLaunchId || token === expectedLaunchId)));
    });
    socket.on("error", () => finish(false));
  });
}

function isLiveLauncherByStartStamp(rawPid, rawStart) {
  const s = String(rawPid || "").trim();
  const expectedStart = String(rawStart || "").trim();
  if (!/^[1-9][0-9]*$/.test(s) || !expectedStart) return false;
  const pid = Number(s);
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    const res = spawnSync("ps", ["-p", String(pid), "-o", "stat=,lstart="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1_000,
    });
    if (res.status !== 0 || typeof res.stdout !== "string") return false;
    const line = res.stdout.trim();
    const firstSpace = line.search(/\s/);
    if (firstSpace <= 0) return false;
    const stat = line.slice(0, firstSpace).trim().toUpperCase();
    const lstart = line.slice(firstSpace).trim();
    if (!stat || stat.startsWith("Z")) return false;
    return lstart === expectedStart;
  } catch {
    return false;
  }
}

async function isLiveLauncher(rawPort, rawPid, rawStart, expectedLaunchId) {
  const portStr = String(rawPort || "").trim();
  if (portStr) {
    if (!/^[1-9][0-9]*$/.test(portStr)) return false;
    const port = Number(portStr);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return false;
    return await probeLauncherPort(port, expectedLaunchId);
  }
  return isLiveLauncherByStartStamp(rawPid, rawStart);
}

// If `seat-launch.mjs` is alive for this exact launch, let its exit trap own the single checkout reply.
if (
  await isLiveLauncher(
    process.env.AGENT_KIT_LAUNCHER_PORT,
    process.env.AGENT_KIT_LAUNCHER_PID,
    process.env.AGENT_KIT_LAUNCHER_START,
    launchId,
  )
) {
  quiet();
}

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

#!/usr/bin/env node
/**
 * Launch a named Claude Code seat (`XX-cos`, `XX-dev`, etc.) with automatic
 * prefix resolution and startup priming so the seat checks in on Board,
 * fetches any newer cross-machine handoff, checks its unread inbox, and picks
 * up cleanly via `/ready` or its charter startup flow.
 *
 * Installed as `~/.claude/scripts/seat-launch.mjs` with `~/.local/bin/cos`
 * and `~/.local/bin/seat` shims by `./install.sh`. Also works directly via
 * `node ~/.claude/scripts/seat-launch.mjs ...` when a native `claude` binary
 * is on PATH.
 *
 * Usage:
 *   cos [prefix|seat-name] [--no-prime] [--dry-run] [--json] [-- <claude args...>]
 *   seat <role|slot> [prefix|seat-name] [--no-prime] [--dry-run] [--json] [-- <claude args...>]
 */

import { execFileSync, spawnSync } from "node:child_process";
import { constants as osConstants, homedir } from "node:os";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Preserve exact case (matching seat.py / board.mjs), reject nested `--` flattening ambiguity.
const VALID_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const VALID_PREFIX = /^[A-Za-z0-9][A-Za-z0-9-]{0,48}$/;

// Canonical role/slot mappings aligned with charters/catalogue.md.
const SLOT_TO_ROLE = new Map([
  ["cos", "cos"],
  ["dev", "dev"],
  ["review", "review"],
  ["lead", "lead"],
  ["ux", "lead"],
  ["prompts", "lead"],
  ["copy", "lead"],
  ["architect", "architect"],
  ["arch", "architect"],
  ["researcher", "researcher"],
  ["research", "researcher"],
  ["docs", "docs"],
  ["analyst", "analyst"],
  ["ops", "ops"],
]);

const ROLE_DEFAULT_SLOT = new Map([
  ["architect", "arch"],
  ["researcher", "research"],
]);

const SINGLETON_ROLES = new Set(["ops"]);

const KNOWN_SLOTS = new Set([
  ...SLOT_TO_ROLE.keys(),
  ...ROLE_DEFAULT_SLOT.values(),
]);

const USAGE = `Usage: cos [prefix|seat-name] [--no-prime] [--dry-run] [--json] [-- <claude args...>]
       seat <role|slot> [prefix|seat-name] [--no-prime] [--dry-run] [--json] [-- <claude args...>]

Examples:
  cos                  # in acme-portal -> claude --agent cos -n ap-cos "<prime>"
  cos ap               # explicit two-letter prefix -> ap-cos
  cos ak-cos           # explicit full seat name -> ak-cos
  seat dev             # -> XX-dev (reuses repo's local handoff/Board prefix if present)
  seat dev2            # -> XX-dev2 with --agent dev
  seat ops             # -> ops (checks in on agent-kit/status)
  seat review --no-prime
  cos --dry-run        # print resolved seat name and claude command without launching`;

export function parseRoleAndSlot(raw) {
  const token = String(raw || "").trim().toLowerCase();
  if (!token) return null;
  if (SLOT_TO_ROLE.has(token)) {
    const role = SLOT_TO_ROLE.get(token);
    const slot = ROLE_DEFAULT_SLOT.get(token) || token;
    return { role, slot };
  }
  // Numbered slots such as dev2..dev10..dev99, review2, docs2 (not singleton ops).
  const numbered = /^([a-z]+)([2-9]|[1-9][0-9]+)$/.exec(token);
  if (numbered && SLOT_TO_ROLE.has(numbered[1])) {
    const base = numbered[1];
    const role = SLOT_TO_ROLE.get(base);
    if (SINGLETON_ROLES.has(role)) return null;
    const baseSlot = ROLE_DEFAULT_SLOT.get(base) || base;
    return { role, slot: `${baseSlot}${numbered[2]}` };
  }
  return null;
}

export function resolveProjectName(cwd) {
  const start = resolve(cwd || process.cwd());
  try {
    const common = execFileSync(
      "git",
      ["-C", start, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (common) {
      return basename(common) === ".git" ? basename(dirname(common)) : basename(common);
    }
  } catch {
    // Not a git checkout or git unavailable; fall back to folder name.
  }
  return basename(start);
}

export function deriveInitials(projectName) {
  const clean = String(projectName || "")
    .replace(/\.git$/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2");
  const words = clean
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`;
  }
  const single = (words[0] || "repo").replace(/[^a-z0-9]/g, "");
  return (single.slice(0, 2) || "rp").toLowerCase();
}

function listRecentHandoffs(dir) {
  if (!existsSync(dir)) return [];
  const items = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".md") || entry.endsWith(".md.prev")) continue;
    const full = join(dir, entry);
    let mtimeMs = 0;
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }
    const stem = entry.slice(0, -3);
    // Skip flattened nested seat slugs (e.g. `org--ak-cos`) to avoid turning `org/ak-cos` into a literal `--` seat.
    if (stem.includes("--") || !VALID_NAME.test(stem)) continue;
    items.push({ stem, mtimeMs });
  }
  return items;
}

function listRecentBoardThreads(dir) {
  if (!existsSync(dir)) return [];
  const items = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json") || entry.endsWith(".handoff.json")) continue;
    const full = join(dir, entry);
    let mtimeMs = 0;
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }
    let stem = entry.slice(0, -5);
    try {
      const parsed = JSON.parse(readFileSync(full, "utf8"));
      if (parsed && typeof parsed.seat === "string" && parsed.seat.trim()) {
        stem = parsed.seat.trim();
      }
    } catch {
      // Fall back to filename stem if JSON is unreadable.
    }
    if (stem.includes("--") || stem.includes("/") || !VALID_NAME.test(stem)) continue;
    items.push({ stem, mtimeMs });
  }
  return items;
}

export function extractPrefixFromSeat(stem) {
  const idx = stem.lastIndexOf("-");
  if (idx <= 0 || idx >= stem.length - 1) return null;
  const prefix = stem.slice(0, idx);
  const tail = stem.slice(idx + 1).toLowerCase();
  if (!VALID_PREFIX.test(prefix) || prefix.includes("--")) return null;
  const baseTail = tail.replace(/[0-9]+$/, "");
  if (!KNOWN_SLOTS.has(tail) && !KNOWN_SLOTS.has(baseTail)) return null;
  return { prefix, slot: tail };
}

export function resolveSeatName({ project, role, slot, override, handoffsDir }) {
  const handoffs = handoffsDir || join(homedir(), "dev", "handoffs");
  const cleanOverride = String(override || "").trim();

  if (cleanOverride) {
    if (role === "ops" && cleanOverride.toLowerCase() === "ops") {
      return { seat: "ops", source: "explicit" };
    }
    const candidate = cleanOverride.includes("-") ? cleanOverride : `${cleanOverride}-${slot}`;
    if (!VALID_NAME.test(candidate) || candidate.includes("--")) {
      throw new Error(`invalid seat name "${candidate}" (use letters, digits, single hyphens)`);
    }
    return { seat: candidate, source: "explicit" };
  }

  if (role === "ops") {
    return { seat: "ops", source: "ops-default" };
  }

  const projDir = join(handoffs, project);
  const boardDir = join(projDir, "board");
  const files = [
    ...listRecentHandoffs(projDir),
    ...listRecentBoardThreads(boardDir),
  ];
  // Deduplicate exact stems while keeping newest mtime across handoff + board dirs.
  const newestByStem = new Map();
  for (const item of files) {
    const prev = newestByStem.get(item.stem);
    if (!prev || item.mtimeMs > prev) newestByStem.set(item.stem, item.mtimeMs);
  }
  const stems = [...newestByStem.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([stem]) => stem);

  // 1. Exact slot match (case-insensitive suffix match, preserving exact on-disk case).
  const exactSuffix = `-${slot}`;
  const exact = stems.find(
    (s) => s.toLowerCase().endsWith(exactSuffix) && s.length > exactSuffix.length && VALID_NAME.test(s),
  );
  if (exact) {
    return { seat: exact, source: "existing-seat" };
  }

  // 2. Reuse the repo's established prefix from its cos seat (or any known seat).
  const cosSeat = stems.find((s) => s.toLowerCase().endsWith("-cos") && s.length > 4);
  if (cosSeat) {
    const prefix = cosSeat.slice(0, -4);
    const candidate = `${prefix}-${slot}`;
    if (VALID_NAME.test(candidate)) {
      return { seat: candidate, source: "existing-cos-prefix" };
    }
  }
  for (const s of stems) {
    const parsed = extractPrefixFromSeat(s);
    if (parsed) {
      const candidate = `${parsed.prefix}-${slot}`;
      if (VALID_NAME.test(candidate)) {
        return { seat: candidate, source: "existing-prefix" };
      }
    }
  }

  // 3. Derive XX initials from the repository folder name.
  const prefix = deriveInitials(project);
  const candidate = `${prefix}-${slot}`;
  return { seat: candidate, source: "derived-initials" };
}

export function buildPrimePrompt({ role, seat }) {
  const channelFlag = role === "ops" ? " --channel agent-kit/status" : "";
  const checkinCmd = `uv run python ~/.claude/scripts/board.py checkin${channelFlag}`;
  const fetchCmd = `uv run python ~/.claude/scripts/board.py fetch-handoff${channelFlag}`;
  let tail;
  if (role === "cos") {
    tail =
      "If a handoff exists, follow /ready; otherwise summarize the repo and Board status in 10 lines or fewer per your charter and wait for my direction.";
  } else if (role === "ops") {
    tail =
      "If a handoff exists, follow /ready; otherwise read the latest numbers from the ledger per your charter and ask what to look at.";
  } else {
    tail =
      "If a handoff exists, follow /ready; otherwise report ready in 5 lines or fewer and wait for a brief or direction.";
  }
  return (
    `Start this ${role} seat (${seat}): run \`${checkinCmd}\`, ` +
    `\`${fetchCmd}\`, ` +
    "`uv run python ~/.claude/scripts/board.py inbox --unread`, and " +
    "`uv run python ~/.claude/scripts/seat.py`. " +
    tail
  );
}

export function parseCliArgs(argv) {
  let dryRun = false;
  let noPrime = false;
  let json = false;
  let help = false;
  let cwd = process.cwd();
  const positional = [];
  const passthrough = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      passthrough.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--dry-run" || arg === "--print-cmd") {
      dryRun = true;
    } else if (arg === "--no-prime") {
      noPrime = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--cwd") {
      const next = argv[i + 1];
      if (!next || next === "--" || next.startsWith("-")) {
        throw new Error("--cwd requires a directory path");
      }
      cwd = next;
      i++;
    } else if (arg.startsWith("--cwd=")) {
      const val = arg.slice("--cwd=".length);
      if (!val) throw new Error("--cwd requires a directory path");
      cwd = val;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option "${arg}" (use -- before extra claude flags)`);
    } else {
      positional.push(arg);
    }
  }

  return { dryRun, noPrime, json, help, cwd, positional, passthrough };
}

export function buildLaunchPlan(argv, env = process.env) {
  const parsed = parseCliArgs(argv);
  if (parsed.help) return { help: true };

  if (parsed.positional.length > 2) {
    throw new Error(`unexpected extra argument "${parsed.positional[2]}" (use -- before extra claude flags)`);
  }
  const roleArg = parsed.positional[0];
  const override = parsed.positional[1] || "";
  if (!roleArg) {
    throw new Error("missing role (try: cos, or seat <role> [prefix])");
  }
  const roleInfo = parseRoleAndSlot(roleArg);
  if (!roleInfo) {
    throw new Error(
      `unknown role "${roleArg}" (valid: cos, dev, dev2.., review, lead, ux, prompts, copy, arch, research, docs, analyst, ops)`,
    );
  }

  const resolvedCwd = resolve(parsed.cwd);
  if (!existsSync(resolvedCwd) || !statSync(resolvedCwd).isDirectory()) {
    throw new Error(`working directory does not exist: ${resolvedCwd}`);
  }

  const project = resolveProjectName(resolvedCwd);
  const handoffsDir = env.AGENT_KIT_HANDOFFS_DIR || join(homedir(), "dev", "handoffs");
  const { seat, source } = resolveSeatName({
    project,
    role: roleInfo.role,
    slot: roleInfo.slot,
    override,
    handoffsDir,
  });

  const claudeBin = env.AGENT_KIT_CLAUDE_BIN || "claude";
  const claudeArgs = ["--agent", roleInfo.role, "-n", seat, ...parsed.passthrough];
  const prime = parsed.noPrime ? null : buildPrimePrompt({ role: roleInfo.role, seat });
  if (prime) claudeArgs.push(prime);

  return {
    help: false,
    dryRun: parsed.dryRun,
    json: parsed.json,
    cwd: resolvedCwd,
    project,
    role: roleInfo.role,
    slot: roleInfo.slot,
    seat,
    source,
    prime,
    claudeBin,
    claudeArgs,
  };
}

function shellQuote(arg) {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function exitCodeForSignal(signal) {
  const num = osConstants?.signals?.[signal];
  return typeof num === "number" ? 128 + num : 1;
}

function main() {
  let plan;
  try {
    plan = buildLaunchPlan(process.argv.slice(2));
  } catch (err) {
    console.error(`seat-launch: ${err.message}`);
    console.error(USAGE);
    process.exit(2);
  }

  if (plan.help) {
    console.log(USAGE);
    return;
  }

  if (plan.dryRun) {
    if (plan.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      const rendered = [plan.claudeBin, ...plan.claudeArgs].map(shellQuote).join(" ");
      console.log(`seat: ${plan.seat} (role=${plan.role}, project=${plan.project}, source=${plan.source})`);
      console.log(rendered);
    }
    return;
  }

  const res = spawnSync(plan.claudeBin, plan.claudeArgs, {
    cwd: plan.cwd,
    stdio: "inherit",
    shell: false,
  });
  if (res.error) {
    if (res.error.code === "ENOENT") {
      console.error(`seat-launch: "${plan.claudeBin}" was not found on PATH. Install Claude Code CLI first.`);
    } else {
      console.error(`seat-launch: failed to launch ${plan.claudeBin}: ${res.error.message}`);
    }
    process.exit(1);
  }
  if (res.signal) {
    console.error(`seat-launch: ${plan.claudeBin} terminated by signal ${res.signal}`);
    process.exit(exitCodeForSignal(res.signal));
  }
  process.exit(res.status ?? 0);
}

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url));

if (isMain) main();

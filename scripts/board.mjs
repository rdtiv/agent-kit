#!/usr/bin/env node
/**
 * Check a seat in and out on the team's Vercel Board, post status updates, and
 * fetch handoffs across machines — directly via the @vercel/board SDK.
 *
 * Design rules (aligned with @vercel/board@0.81.0):
 * - One live thread per seat in `<repo>/status`.
 * - State labels (`state`, `seat`, `machine`, `closed`, `handoff_att`, `handoff_at`)
 *   live ONLY on the thread's root card — never on replies, because protocol/local
 *   Board label filters match any message in a thread or its root.
 * - Replies keep the chronological trail and bump thread activity; the root card
 *   is edited in parallel so channel views always show the seat's latest status.
 * - Cross-Mac continuity: `checkin` / `status` / `checkout` verify the live open
 *   `seat=<seat>` thread on Board so Mini and Air never drift onto a closed thread
 *   or create duplicate open threads.
 * - Hosted Board compatibility: recognizes Vercel discovery URLs
 *   (`https://api.vercel.com/v1/messageboard/boards/<id>?teamId=<team>`) and
 *   falls back to `vercel api` when macOS Keychain-only or DPoP-bound logins are used.
 * - Fail-open: Board trouble never stops a seat; every command exits 0 and prints
 *   what went wrong.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_FLEET_CHANNEL,
  buildMachineLabels,
  collectMachineRecord,
  computeFreshness,
  diffManagedMachineLabels,
  filterMachineRecords,
  formatMachineCard,
  parseMachineCard,
  resolveCommandExec,
} from "./machine-registry.mjs";

const STATES = new Set(["working", "paused", "blocked", "done", "handoff", "off"]);
const OPEN_STATES = ["working", "paused", "blocked", "done", "handoff"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const HANDOFFS = join(homedir(), "dev", "handoffs");

const USAGE = `Usage: node ~/.claude/scripts/board.mjs checkin [--channel <path>] [--seat <name>] [--runtime <name>] [--dry-run]
       node ~/.claude/scripts/board.mjs status <working|paused|blocked|done|handoff|off> "<line>" [--attach <file>] [--channel <path>] [--no-sync] [--seat <name>] [--runtime <name>] [--dry-run]
       node ~/.claude/scripts/board.mjs checkout ["<line>"] [--channel <path>] [--seat <name>] [--runtime <name>] [--if-open] [--dry-run]
       node ~/.claude/scripts/board.mjs fetch-handoff [--channel <path>] [--seat <name>] [--force] [--stdout] [--dry-run]
       node ~/.claude/scripts/board.mjs inbox [--seat <name>] [--unread] [--wait <dur>] [--after <cursor>] [--mark-read <id>] [--limit <n>] [--json] [--dry-run]
       node ~/.claude/scripts/board.mjs read [--channel <path>] [--label k=v] [--limit <n>] [--json] [--dry-run]
       node ~/.claude/scripts/board.mjs sweep [--channel <path>] [--older-than <dur>] [--done-older-than <dur>] [--include-cos] [--apply] [--json] [--dry-run]
       node ~/.claude/scripts/board.mjs register-machine [--channel fleet/machines] [--machine <name>] [--tier <tier>] [--root <dir>]... [--cap <tag>]... [--json] [--dry-run]
       node ~/.claude/scripts/board.mjs machines [--channel fleet/machines] [--repo <owner/repo|slug>] [--cap <tag>] [--os <os>] [--cli <name>] [--json] [--dry-run]

Can also be invoked via the compatible shim: uv run python ~/.claude/scripts/board.py ...
Board trouble never stops a seat: every command exits 0 and prints what went wrong.`;

export function normalizeRuntime(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return null;
  if (s === "claude" || s === "claude-code") return "claude";
  if (s === "agy" || s === "antigravity" || s === "gemini") return "gemini";
  if (s === "grok" || s === "grok-build") return "grok";
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(s) ? s : null;
}

export function channelSlug(name) {
  const slug = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[_-]+/, "");
  return slug || "repo";
}

export function normalizeChannel(ch) {
  if (!ch) return null;
  const parts = String(ch)
    .split("/")
    .filter(Boolean)
    .map(channelSlug);
  return parts.length ? parts.join("/") : null;
}

export function profileSlug(seat) {
  // @vercel/board@0.81.0 nested profile name (PROFILE_NAME, max 128 chars):
  //   /^[a-z][a-z0-9-]*(?:\/[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?)*$/i
  const rawParts = String(seat || "seat")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!rawParts.length) return "seat";

  let first = rawParts[0]
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!first) first = "seat";
  if (!/^[a-z]/.test(first)) first = `s-${first}`;
  first = first.replace(/-+$/, "") || "seat";

  const parts = [first];
  for (let i = 1; i < rawParts.length; i++) {
    const seg = rawParts[i]
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[_-]+|[_-]+$/g, "");
    if (seg) parts.push(seg);
  }

  let slug = parts.join("/");
  if (slug.length > 128) {
    slug = slug.slice(0, 128).replace(/[/_-]+$/, "");
  }
  return slug || "seat";
}

export function seatFileSlug(seat) {
  return (
    String(seat || "seat")
      .replace(/[\\/]+/g, "--")
      .replace(/\.\.+/g, "-")
      .replace(/^[.-]+|[.-]+$/g, "") || "seat"
  );
}

export function parseVercelBoardUrl(rawUrl) {
  if (!rawUrl) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const m = /^\/v1\/messageboard\/boards\/([^/]+)\/?$/.exec(parsed.pathname);
  if (parsed.origin !== "https://api.vercel.com" || !m) return null;
  let boardId;
  try {
    boardId = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  if (!boardId) return null;
  const team = parsed.searchParams.get("teamId") || parsed.searchParams.get("slug") || null;
  return {
    boardId,
    team,
  };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatCardStamp(d = new Date()) {
  return `${MONTHS[d.getMonth()]} ${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatClock(d = new Date()) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatArchiveStamp(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

export function cardText(seat, state, line, info = {}) {
  const where = info.role && info.machine ? ` · ${info.role} on ${info.machine}` : "";
  return `[${seat}] ${state} · ${line}${where} · ${formatCardStamp()}`;
}

function machineName() {
  return hostname().split(".")[0] || "local";
}

function tsMs(ts) {
  if (!ts) return Number.NaN;
  const n = Date.parse(String(ts));
  return Number.isFinite(n) ? n : Number.NaN;
}

function isNewerTs(a, b) {
  if (!a) return false;
  if (!b) return true;
  const am = tsMs(a);
  const bm = tsMs(b);
  if (Number.isFinite(am) && Number.isFinite(bm)) return am > bm;
  if (Number.isFinite(am) && !Number.isFinite(bm)) return true;
  if (!Number.isFinite(am) && Number.isFinite(bm)) return false;
  return String(a) > String(b);
}

function isAtOrBeforeTs(a, b) {
  if (!a || !b) return false;
  const am = tsMs(a);
  const bm = tsMs(b);
  if (!Number.isFinite(am) || !Number.isFinite(bm)) return false;
  return am <= bm;
}

function projectNameFromCwd(cwd) {
  let p = cwd || process.cwd();
  if (p.includes("/.claude/worktrees/")) {
    p = p.split("/.claude/worktrees/", 1)[0];
  }
  while (!existsSync(p) && dirname(p) !== p) {
    p = dirname(p);
  }
  try {
    const out = execFileSync(
      "git",
      ["-C", p, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (out) {
      const base = basename(out);
      return base === ".git" ? basename(dirname(out)) : base;
    }
  } catch {
    // not a git repository
  }
  return basename(resolve(p));
}

function threadFile(project, seat) {
  return join(HANDOFFS, project, "board", `${seatFileSlug(seat)}.json`);
}

function handoffMetaFile(project, seat) {
  return join(HANDOFFS, project, "board", `${seatFileSlug(seat)}.handoff.json`);
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function readThreadFile(tf) {
  try {
    const parsed = JSON.parse(readFileSync(tf, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeThreadFile(tf, data) {
  mkdirSync(dirname(tf), { recursive: true });
  writeFileSync(tf, JSON.stringify(data) + "\n", "utf8");
}

export function parseDurationMs(raw) {
  const s = String(raw || "").trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(s);
  if (!m) return null;
  const n = Number.parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2] || "s";
  const mult = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
  const ms = Math.round(n * mult);
  if (ms <= 0 || ms > 24 * 3_600_000) return null;
  return ms;
}

const DEFAULT_SWEEP_OLDER_THAN = "7d";
const DEFAULT_SWEEP_DONE_OLDER_THAN = "24h";
const MAX_SWEEP_AGE_MS = 365 * 24 * 3_600_000;

export function parseAgeDurationMs(raw) {
  const s = String(raw || "").trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)$/.exec(s);
  if (!m) return null;
  const n = Number.parseFloat(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2];
  const mult = unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  const ms = Math.round(n * mult);
  if (ms <= 0 || ms > MAX_SWEEP_AGE_MS) return null;
  return ms;
}

export function isCosSeatName(seat) {
  const s = String(seat || "").trim().toLowerCase();
  return s === "cos" || s.endsWith("-cos");
}

function parseIsoMs(raw) {
  if (!raw || typeof raw !== "string") return 0;
  const t = Date.parse(raw);
  return Number.isFinite(t) && t > 0 ? t : 0;
}

export function resolveThreadActivityMs(thread) {
  const root = thread?.message;
  const last = thread?.last;
  return Math.max(
    parseIsoMs(root?.editedAt),
    parseIsoMs(root?.createdAt),
    parseIsoMs(last?.editedAt),
    parseIsoMs(last?.createdAt),
  );
}

export function formatAgeCompact(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  if (ms < 60_000) return `${Math.max(1, Math.floor(ms / 1000))}s`;
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export function isOwnedSeatThread(root, me) {
  const by = root?.by;
  if (!by || typeof by !== "object") return false;
  if (!me?.principal || !by.principal || by.principal !== me.principal) return false;
  const seat = String(root?.labels?.seat || "").trim();
  if (!seat) return false;
  return by.profile === profileSlug(seat);
}

export function parseSweepArgs(rawArgv) {
  const opts = {
    dry: false,
    json: false,
    apply: false,
    includeCos: false,
    channel: null,
    project: null,
    role: null,
    seat: null,
    olderThan: null,
    doneOlderThan: null,
    flagError: null,
  };
  const BOOL_FLAGS = new Set(["--dry-run", "--json", "--apply", "--include-cos"]);
  const VALUE_FLAGS = {
    "--channel": { key: "channel", desc: "a channel name (e.g. my-app/status)" },
    "--project": { key: "project", desc: "a project name" },
    "--role": { key: "role", desc: "a role name" },
    "--seat": { key: "seat", desc: "a seat name" },
    "--older-than": { key: "olderThan", desc: "a duration (e.g. 7d, 48h)" },
    "--done-older-than": { key: "doneOlderThan", desc: "a duration (e.g. 24h, 12h)" },
  };
  // Scan defensively for --json / --dry-run first so error formatting honors --json
  // even when an earlier flag fails validation.
  for (const tok of rawArgv) {
    if (tok === "--json") opts.json = true;
    else if (tok === "--dry-run") opts.dry = true;
  }

  let sawSub = false;
  for (let i = 0; i < rawArgv.length; i++) {
    const tok = rawArgv[i];
    if (!sawSub && tok === "sweep") {
      sawSub = true;
      continue;
    }
    if (BOOL_FLAGS.has(tok)) {
      if (tok === "--dry-run") opts.dry = true;
      else if (tok === "--json") opts.json = true;
      else if (tok === "--apply") opts.apply = true;
      else if (tok === "--include-cos") opts.includeCos = true;
      continue;
    }
    const eq = tok.indexOf("=");
    if (tok.startsWith("--") && eq > 2) {
      const flag = tok.slice(0, eq);
      const val = tok.slice(eq + 1);
      if (BOOL_FLAGS.has(flag)) {
        opts.flagError ||= `${flag} does not take a value`;
        continue;
      }
      const spec = VALUE_FLAGS[flag];
      if (!spec) {
        opts.flagError ||= `unknown or unsupported flag for sweep: ${flag}`;
        continue;
      }
      if (!val || !val.trim() || val.startsWith("-")) {
        opts.flagError ||= `${flag} requires ${spec.desc}`;
        continue;
      }
      if (spec.key === "channel" && !normalizeChannel(val)) {
        opts.flagError ||= `--channel must be a valid channel name (e.g. my-app/status)`;
        continue;
      }
      opts[spec.key] = val;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, tok)) {
      const spec = VALUE_FLAGS[tok];
      const next = i + 1 < rawArgv.length ? rawArgv[i + 1] : null;
      if (!next || !next.trim() || next.startsWith("-")) {
        opts.flagError ||= `${tok} requires ${spec.desc}`;
        continue;
      }
      if (spec.key === "channel" && !normalizeChannel(next)) {
        opts.flagError ||= `--channel must be a valid channel name (e.g. my-app/status)`;
        i++;
        continue;
      }
      opts[spec.key] = next;
      i++;
      continue;
    }
    if (tok.startsWith("-")) {
      opts.flagError ||= `unknown or unsupported flag for sweep: ${tok}`;
      continue;
    }
    opts.flagError ||= `unexpected argument for sweep: ${tok}`;
  }
  return opts;
}

const LIFECYCLE_LABEL_KEYS = new Set(["state", "closed"]);
const SWEEP_EVENT_WINDOW_LIMIT = 100;

export function hasUneditedRootChanges(root) {
  // On @vercel/board, version === revision means no label or reaction changed the root
  // since its last post or text edit, so root createdAt/editedAt is proven complete.
  if (typeof root?.version === "number" && typeof root?.revision === "number") {
    return root.version !== root.revision;
  }
  return true;
}

export function extractLatestLifecycleLabelMs(events, targetId = null) {
  let best = 0;
  for (const ev of Array.isArray(events) ? events : []) {
    if (ev?.type !== "labels.changed") continue;
    if (targetId && ev?.payload?.id !== targetId && ev?.message?.id !== targetId) continue;
    const setKeys = ev?.payload?.set && typeof ev.payload.set === "object" ? Object.keys(ev.payload.set) : [];
    const unsetKeys = Array.isArray(ev?.payload?.unset) ? ev.payload.unset : [];
    const touched = [...setKeys, ...unsetKeys].some((k) => LIFECYCLE_LABEL_KEYS.has(k));
    if (!touched) continue;
    const ms = parseIsoMs(ev.createdAt);
    if (ms > best) best = ms;
  }
  return best;
}

export function verifyLifecycleFreshness(entry, root, eventWindow, nowMs) {
  if (!hasUneditedRootChanges(root)) {
    return { status: "verified", activityMs: entry.activityMs };
  }
  if (!eventWindow?.ok || !Array.isArray(eventWindow.events)) {
    return { status: "unverified", reason: eventWindow?.reason || "events_unavailable" };
  }
  // Conservatively fail closed if any labels.changed event in the window has a malformed timestamp.
  for (const ev of eventWindow.events) {
    if (ev?.type === "labels.changed" && parseIsoMs(ev.createdAt) === 0) {
      return { status: "unverified", reason: "events_unavailable" };
    }
  }
  const labelMs = extractLatestLifecycleLabelMs(eventWindow.events, entry.id);
  const effectiveMs = Math.max(entry.activityMs, labelMs);
  if (nowMs - effectiveMs <= entry.thresholdMs) {
    return { status: "active", activityMs: effectiveMs };
  }
  // Safe to sweep only when the channel event window strictly spans back before cutoffMs.
  // Never trust events.length < SWEEP_EVENT_WINDOW_LIMIT as "complete": Board can prune
  // superseded events (e.g. removed reactions) after slicing the last N entries, yielding
  // a short page whose oldest event is still newer than cutoffMs.
  const cutoffMs = nowMs - entry.thresholdMs;
  if (eventWindow.oldestMs > 0 && eventWindow.oldestMs < cutoffMs) {
    return { status: "verified", activityMs: effectiveMs };
  }
  return { status: "unverified", reason: "events_window_truncated" };
}

async function fetchChannelEventWindow(b, channel) {
  if (typeof b?.poll !== "function") {
    return { ok: false, reason: "events_unavailable", error: "poll unavailable" };
  }
  try {
    const page = await b.poll({ channel, last: SWEEP_EVENT_WINDOW_LIMIT });
    if (!page || !Array.isArray(page.events)) {
      return { ok: false, reason: "events_unavailable", error: "malformed events response" };
    }
    const events = page.events;
    let oldestMs = 0;
    for (const ev of events) {
      const ms = parseIsoMs(ev?.createdAt);
      if (ev?.type === "labels.changed" && ms === 0) {
        return { ok: false, reason: "events_unavailable", error: "malformed labels.changed timestamp" };
      }
      if (ms > 0 && (oldestMs === 0 || ms < oldestMs)) oldestMs = ms;
    }
    return {
      ok: true,
      events,
      oldestMs,
    };
  } catch (err) {
    return {
      ok: false,
      reason: "events_unavailable",
      error: errMsg(err),
    };
  }
}

export function evaluateSweepCandidates(
  threads,
  {
    olderThanMs = 7 * 86_400_000,
    doneOlderThanMs = 86_400_000,
    includeCos = false,
    nowMs = Date.now(),
  } = {},
) {
  const candidates = [];
  const protectedCos = [];
  const kept = [];
  const skippedUnknownAge = [];

  for (const t of Array.isArray(threads) ? threads : []) {
    if (!isOpenSeatThread(t)) continue;
    const root = t.message;
    const labels = root.labels || {};
    const seat = String(labels.seat || "").trim();
    const state = String(labels.state || "working").trim().toLowerCase();
    const activityMs = resolveThreadActivityMs(t);
    if (activityMs <= 0) {
      skippedUnknownAge.push({ id: root.id, seat, state });
      continue;
    }
    const ageMs = nowMs - activityMs;
    const thresholdMs = state === "done" ? doneOlderThanMs : olderThanMs;
    const entry = {
      id: root.id,
      seat,
      state,
      machine: String(labels.machine || "").trim(),
      branch: String(labels.branch || "").trim(),
      activityAt: new Date(activityMs).toISOString(),
      activityMs,
      ageMs,
      age: formatAgeCompact(ageMs),
      thresholdMs,
      reason: state === "done" ? "done_expired" : "inactive_expired",
    };

    if (ageMs <= thresholdMs) {
      kept.push(entry);
      continue;
    }
    if (!includeCos && isCosSeatName(seat)) {
      protectedCos.push(entry);
      continue;
    }
    candidates.push(entry);
  }

  candidates.sort((a, b) => a.activityMs - b.activityMs || String(a.id).localeCompare(String(b.id)));
  protectedCos.sort((a, b) => a.activityMs - b.activityMs || String(a.id).localeCompare(String(b.id)));
  kept.sort((a, b) => b.activityMs - a.activityMs || String(a.id).localeCompare(String(b.id)));
  return { candidates, protectedCos, kept, skippedUnknownAge };
}

function resolveBoardModulePath() {
  const candidates = [
    process.env.AGENT_KIT_BOARD_LIB,
    join(homedir(), ".claude", "lib", "board"),
    join(SCRIPT_DIR, "..", "lib", "board"),
    join(SCRIPT_DIR, "board-runtime"),
  ].filter(Boolean);

  for (const root of candidates) {
    const pkgPath = join(root, "node_modules", "@vercel", "board", "package.json");
    if (!existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const exp = pkg.exports?.["."];
      const rel =
        (typeof exp === "string" ? exp : exp?.node || exp?.import || exp?.default) ||
        pkg.main ||
        "./dist/index.node.mjs";
      const full = resolve(dirname(pkgPath), rel);
      if (existsSync(full)) return full;
    } catch {
      // keep searching
    }
  }
  return null;
}

async function loadBoardSdk() {
  const modPath = resolveBoardModulePath();
  if (modPath) {
    return import(pathToFileURL(modPath).href);
  }
  try {
    return await import("@vercel/board");
  } catch {
    return null;
  }
}

function readDirectVercelToken() {
  const envToken =
    process.env.BOARD_TOKEN?.trim() ||
    process.env.VERCEL_AUTH_TOKEN?.trim() ||
    process.env.VERCEL_OIDC_TOKEN?.trim();
  if (envToken) {
    // Any explicitly configured env token pins the caller's identity; never silently
    // switch principals by falling back to local `vercel api` credentials on 401.
    return { token: envToken, explicit: true };
  }
  const home = homedir();
  const candidates = [
    process.env.XDG_DATA_HOME ? join(process.env.XDG_DATA_HOME, "com.vercel.cli", "auth.json") : null,
    process.env.APPDATA ? join(process.env.APPDATA, "com.vercel.cli", "Data", "auth.json") : null,
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "com.vercel.cli", "Data", "auth.json") : null,
    join(home, "Library", "Application Support", "com.vercel.cli", "auth.json"),
    join(home, ".local", "share", "com.vercel.cli", "auth.json"),
  ].filter(Boolean);
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed?.token === "string" && parsed.token.trim()) {
        // The CLI refreshes its token only when the CLI itself runs; one past expiresAt
        // (seconds) is refused with 403 invalidToken, so let `vercel api` answer and refresh.
        const exp = Number(parsed.expiresAt);
        if (Number.isFinite(exp) && exp > 0 && exp * 1000 <= Date.now() + 60_000) {
          continue;
        }
        return { token: parsed.token.trim(), explicit: false };
      }
    } catch {
      // keep trying
    }
  }
  return { token: null, explicit: false };
}

export function parseRawHttpResponse(raw) {
  const text = String(raw || "");
  // Real `vercel api -i` writes `HTTP 200 OK\n`; standard HTTP/proxies write `HTTP/1.1 200 OK` or `HTTP/2 200`.
  if (!/^HTTP(?:\/\S+)?\s+\d{3}(?:\s|$)/i.test(text)) return null;
  const crlf = text.indexOf("\r\n\r\n");
  const lf = text.indexOf("\n\n");
  let sepIdx = -1;
  let sepLen = 0;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    sepIdx = crlf;
    sepLen = 4;
  } else if (lf !== -1) {
    sepIdx = lf;
    sepLen = 2;
  }
  const headText = sepIdx === -1 ? text : text.slice(0, sepIdx);
  const bodyText = sepIdx === -1 ? "" : text.slice(sepIdx + sepLen);
  const lines = headText.split(/\r?\n/);
  const statusMatch = /^HTTP(?:\/\S+)?\s+(\d{3})(?:\s+(.*))?$/i.exec(lines[0] || "");
  if (!statusMatch) return null;
  const status = Number.parseInt(statusMatch[1], 10);
  const headers = new Headers();
  for (let i = 1; i < lines.length; i++) {
    const colon = lines[i].indexOf(":");
    if (colon <= 0) continue;
    const key = lines[i].slice(0, colon).trim();
    const val = lines[i].slice(colon + 1).trim();
    if (key) headers.append(key, val);
  }
  const nullBody = status === 204 || status === 205 || status === 304;
  return new Response(nullBody ? null : bodyText, { status, headers });
}

function vercelCliFetch(parsedUrl, init = {}) {
  const method = String(init.method || "GET").toUpperCase();
  const endpoint = `${parsedUrl.pathname}${parsedUrl.search}`;
  const args = ["api", endpoint, "-X", method, "-i", "--raw", "--non-interactive"];
  // Pass --scope explicitly when the URL carries a teamId/slug so older Vercel CLI versions
  // (e.g. 50.x) do not overwrite the query's teamId with config.currentTeam.
  const scope = parsedUrl.searchParams.get("teamId") || parsedUrl.searchParams.get("slug");
  if (scope) {
    args.push("--scope", scope);
  }
  const hdrs = new Headers(init.headers || {});
  for (const [k, v] of hdrs.entries()) {
    const lower = k.toLowerCase();
    if (lower === "authorization" || lower === "host" || lower === "content-length") continue;
    args.push("-H", `${k}: ${v}`);
  }
  const hasBody = init.body !== undefined && init.body !== null;
  if (hasBody) {
    args.push("--input", "-");
  }
  const rawBin = process.env.AGENT_KIT_VERCEL_CLI?.trim() || "vercel";
  const resolved = resolveCommandExec(rawBin) || { cmd: rawBin, prefixArgs: [] };
  const waitParam = Number.parseFloat(parsedUrl.searchParams.get("wait") || "");
  const timeoutMs =
    Number.isFinite(waitParam) && waitParam > 0
      ? Math.max(30_000, Math.min(300_000, Math.ceil((waitParam + 15) * 1000)))
      : 30_000;
  return new Promise((resolvePromise, rejectPromise) => {
    const signal = init.signal;
    if (signal?.aborted) {
      const abortErr = new Error("The operation was aborted");
      abortErr.name = "AbortError";
      rejectPromise(abortErr);
      return;
    }
    let settled = false;
    let onAbort = null;
    const cleanup = () => {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
    };
    const child = execFile(
      resolved.cmd,
      [...resolved.prefixArgs, ...args],
      { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (settled) return;
        settled = true;
        cleanup();
        const parsed = parseRawHttpResponse(stdout);
        if (parsed) {
          resolvePromise(parsed);
          return;
        }
        if (!err) {
          resolvePromise(
            new Response(stdout || "", {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
          return;
        }
        const errParsed = parseRawHttpResponse(stderr);
        if (errParsed) {
          resolvePromise(errParsed);
          return;
        }
        if (err.code === "ENOENT") {
          resolvePromise(
            new Response(
              JSON.stringify({
                error: {
                  code: "not_logged_in",
                  message: "You're not logged in to Vercel (no auth.json and vercel CLI not on PATH).",
                },
              }),
              { status: 401, headers: { "content-type": "application/json" } },
            ),
          );
          return;
        }
        const detail = String(stderr || err.message || "vercel api failed").trim().slice(0, 300);
        const status = /401|not logged in|unauthorized|login/i.test(detail) ? 401 : 502;
        resolvePromise(
          new Response(
            JSON.stringify({
              error: {
                code: status === 401 ? "not_logged_in" : "vercel_cli_error",
                message: detail,
              },
            }),
            { status, headers: { "content-type": "application/json" } },
          ),
        );
      },
    );
    if (signal) {
      onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        const abortErr = new Error("The operation was aborted");
        abortErr.name = "AbortError";
        rejectPromise(abortErr);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (child.stdin) {
      child.stdin.on("error", () => {});
      if (hasBody) {
        const payload = typeof init.body === "string" ? init.body : Buffer.from(init.body);
        child.stdin.end(payload);
      } else {
        child.stdin.end();
      }
    }
  });
}

export async function isInvalidToken(res) {
  try {
    const body = await res.clone().json();
    return body?.error?.invalidToken === true;
  } catch {
    return false;
  }
}

const VERCEL_BOARD_ID = /^brd_[^\s/]+$/;

function createVercelFetch() {
  let useCli = false;
  return async (input, init = {}) => {
    const urlStr = input instanceof Request ? input.url : String(input);
    const parsed = new URL(urlStr);

    if (!useCli) {
      const { token, explicit } = readDirectVercelToken();
      if (token) {
        const headers = new Headers(init.headers || {});
        if (!headers.has("authorization")) {
          headers.set("authorization", `Bearer ${token}`);
        }
        const res = await globalThis.fetch(input, { ...init, headers });
        // A DPoP-bound or Keychain-refreshed macOS login returns 401 on plain Bearer; a token
        // past its expiry returns 403 {"error":{"invalidToken":true}} (seen 2026-11-30).
        if (explicit || !(res.status === 401 || (res.status === 403 && (await isInvalidToken(res))))) {
          return res;
        }
        await res.body?.cancel().catch(() => {});
        useCli = true;
      } else {
        // No auth.json on disk (e.g. macOS Keychain-only `vercel login`): delegate to `vercel api`.
        useCli = true;
      }
    }

    return vercelCliFetch(parsed, init);
  };
}

export function buildHostedBoardOptions({ rawUrl = "", boardScope = "", boardName = "", inGhActions = false } = {}) {
  const vercelUrl = parseVercelBoardUrl(rawUrl);
  const team = vercelUrl?.team || boardScope || "";
  const opts = {};
  if (team) opts.team = team;
  if (vercelUrl?.boardId) {
    if (VERCEL_BOARD_ID.test(vercelUrl.boardId)) opts.id = vercelUrl.boardId;
    else opts.name = vercelUrl.boardId;
  } else if (boardName) {
    opts.name = boardName;
  }
  if (!inGhActions) {
    opts.fetch = createVercelFetch();
  }
  return { opts, vercelUrl };
}

async function openBoard(callOpts = null) {
  const sdk = await loadBoardSdk();
  if (!sdk?.board) {
    const localManifest = join(SCRIPT_DIR, "board-runtime", "package.json");
    const hint = existsSync(localManifest)
      ? `run ./install.sh or npm ci --omit=dev --prefix ${join(SCRIPT_DIR, "board-runtime")}`
      : "run ./install.sh to install ~/.claude/lib/board";
    logWarn(callOpts, `board: @vercel/board SDK is not installed (${hint})`);
    return null;
  }

  const rawUrl = process.env.BOARD_URL?.trim() || "";
  const vercelUrl = parseVercelBoardUrl(rawUrl);
  const name = process.env.BOARD_NAME?.trim() || "";
  const inGhActions = Boolean(
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
  );

  // Case 1: Non-Vercel BOARD_URL (local `vb serve`, custom self-hosted Board, test server).
  if (rawUrl && !vercelUrl) {
    const opts = {};
    if (name) opts.name = name;
    return sdk.board(opts);
  }

  // Case 2: Hosted Vercel Board (either BOARD_URL is a Vercel discovery URL, or no BOARD_URL).
  const { opts } = buildHostedBoardOptions({
    rawUrl,
    boardScope: process.env.BOARD_SCOPE?.trim() || "",
    boardName: name,
    inGhActions,
  });

  if (vercelUrl) {
    // Temporarily hide BOARD_URL so sdk.board() selects the hosted vercel() backend rather than http().
    const prevUrl = process.env.BOARD_URL;
    delete process.env.BOARD_URL;
    try {
      return sdk.board(opts);
    } finally {
      if (prevUrl !== undefined) process.env.BOARD_URL = prevUrl;
    }
  }
  return sdk.board(opts);
}

function errMsg(err) {
  if (!err) return "unknown error";
  const msg = err.message || String(err);
  const hint = err.hint ? ` (${err.hint})` : "";
  return `${msg}${hint}`.slice(0, 260);
}

/** A card started on an earlier local day: the channel lists threads by when they started,
 * so a seat that kept one card across days sinks out of view. It moves to a fresh card. */
export function startedBeforeToday(msg, now = new Date()) {
  const ms = tsMs(msg?.createdAt);
  if (!Number.isFinite(ms)) return false;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return ms < startOfToday;
}

/** Scan the earlier cards for their newest handoff; null when the scan is incomplete, and then
 * the seat keeps its open card. rollOverToFreshCard posts the fresh card carrying that handoff,
 * then closes the earlier ones. It returns the new message and throws when the post fails. */
async function scanEarlierCards(b, earlier, seat) {
  const scan = await findLatestHandoffForThreads(b, earlier, seat);
  if (scan.incomplete) {
    // Never post a second card when the earlier ones can't be closed safely.
    console.log("board: could not inspect the earlier cards for handoffs; keeping the open card");
    return null;
  }
  return scan;
}

async function rollOverToFreshCard(client, channel, seat, me, earlier, scan, post) {
  const labels = { ...post.labels };
  if (scan.best && !labels.handoff_att) {
    labels.handoff_att = scan.best.attId;
    labels.handoff_at = scan.best.when || new Date().toISOString();
  }
  const msg = await client.post(channel, { ...post, labels });
  const settled = await Promise.allSettled(
    earlier.flatMap((t) => [
      client.label(t.message.id, { set: { state: "off", closed: "true" } }),
      client.edit(t.message.id, cardText(seat, "off", "continued in a fresh card", me)),
    ]),
  );
  const failed = settled.find((r) => r.status === "rejected");
  if (failed) console.log(`board: could not close an earlier card: ${errMsg(failed.reason)}`);
  return msg;
}

function isOpenSeatThread(t, seat) {
  const root = t?.message;
  if (!root?.id || root.deleted) return false;
  const labels = root.labels || {};
  if (seat) {
    if (labels.seat !== seat) return false;
  } else if (!String(labels.seat || "").trim()) {
    return false;
  }
  const closed = String(labels.closed || "").trim().toLowerCase();
  const state = String(labels.state || "").trim().toLowerCase();
  return closed !== "true" && state !== "off" && state !== "closed";
}

function rootMatchesLabels(t, wantedLabels) {
  const labels = t?.message?.labels || {};
  for (const [k, v] of Object.entries(wantedLabels)) {
    if (labels[k] !== v) return false;
  }
  if (wantedLabels.state && wantedLabels.state !== "off" && labels.closed === "true") {
    return false;
  }
  return true;
}

async function scanChannelUnfiltered(b, channel, predicate, { maxPages = 20, maxMatches = Infinity } = {}) {
  const matched = [];
  const seen = new Set();
  const seenCursors = new Set();
  let before;
  let truncated = false;
  for (let page = 0; page < maxPages; page++) {
    const res = await b.threads({
      channel,
      limit: 100,
      ...(before ? { before } : {}),
    });
    const list = Array.isArray(res?.threads) ? res.threads : [];
    // Walk newest-to-oldest within each page so `maxMatches` keeps the newest matching roots.
    for (let i = list.length - 1; i >= 0; i--) {
      const t = list[i];
      const id = t?.message?.id;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (predicate(t)) {
        matched.push(t);
        if (matched.length >= maxMatches) {
          return { matched: matched.reverse(), truncated: false };
        }
      }
    }
    if (!res?.older || list.length === 0) {
      return { matched: matched.reverse(), truncated: false };
    }
    if (seenCursors.has(res.older)) {
      truncated = true;
      break;
    }
    seenCursors.add(res.older);
    before = res.older;
    if (page === maxPages - 1) {
      truncated = true;
    }
  }
  return { matched: matched.reverse(), truncated };
}

async function findOpenSeatThreads(b, channel, seat) {
  try {
    // Query BOTH standard open states AND all threads for this seat so neither
    // >100 closed threads NOR stateless legacy duplicates can hide an open thread.
    const [openRes, allRes] = await Promise.all([
      b.threads({ channel, label: { seat, state: OPEN_STATES }, limit: 100 }),
      b.threads({ channel, label: { seat }, limit: 100 }),
    ]);
    const openRaw = Array.isArray(openRes?.threads) ? openRes.threads : [];
    const allRaw = Array.isArray(allRes?.threads) ? allRes.threads : [];

    const byId = new Map();
    for (const t of [...openRaw, ...allRaw]) {
      const id = t?.message?.id;
      if (id && isOpenSeatThread(t, seat) && !byId.has(id)) {
        byId.set(id, t);
      }
    }

    // If either filtered query saturated (e.g. >=100 closed/legacy matches with older pages),
    // paginate unfiltered channel threads with `before` (which hosted Board accepts without labels).
    const openSaturated = Boolean(openRes?.older) || openRaw.length >= 100;
    const allSaturated = Boolean(allRes?.older) || allRaw.length >= 100;
    if (openSaturated || allSaturated) {
      const { matched: scanned, truncated } = await scanChannelUnfiltered(
        b,
        channel,
        (t) => isOpenSeatThread(t, seat),
        { maxPages: 20 },
      );
      for (const t of scanned) {
        const id = t?.message?.id;
        if (id && !byId.has(id)) byId.set(id, t);
      }
      if (truncated && byId.size === 0) {
        return {
          ok: false,
          threads: [],
          error: new Error("open-thread scan hit pagination cap before reaching channel start"),
        };
      }
    }

    // Newest-first ordering: keep the newest live thread as primary and supersede older duplicates.
    const threads = [...byId.values()].sort((a, bThread) => {
      const ta = a?.message?.createdAt || "";
      const tb = bThread?.message?.createdAt || "";
      if (ta === tb) return String(bThread.message.id).localeCompare(String(a.message.id));
      return isNewerTs(ta, tb) ? -1 : 1;
    });
    return { ok: true, threads };
  } catch (error) {
    return { ok: false, threads: [], error };
  }
}

async function findLatestHandoffForThreads(b, openThreads, seat) {
  const expectedName = `${seatFileSlug(seat)}.md`;
  let best = null; // { when: string, attId: string }
  const needsScan = [];

  for (const t of openThreads) {
    const root = t?.message;
    if (!root?.id) continue;
    const labels = root.labels || {};
    const attId = labels.handoff_att;
    const handoffAt = labels.handoff_at || "";

    if (attId) {
      const candidateWhen = handoffAt || root.createdAt || "";
      if (!best || isNewerTs(candidateWhen, best.when)) {
        best = { when: candidateWhen, attId };
      }
    }

    // O(1) fast path is provably fresh ONLY when:
    //  1) root carries both `handoff_att` and a valid parseable `handoff_at`, AND
    //  2) either `t.replies` is explicitly numeric `0`, OR `t.last.createdAt` is a valid
    //     parseable timestamp at or before `handoff_at`.
    // Missing `t.replies`, positive `t.replies` with missing `t.last`, or unparseable timestamps
    // always fall back to scanning the thread so a newer legacy upload is never missed.
    const hasExactZeroReplies = typeof t?.replies === "number" && t.replies === 0;
    const latestReplyAt = t?.last?.createdAt || "";
    const provablyFresh =
      Boolean(attId && handoffAt && Number.isFinite(tsMs(handoffAt))) &&
      (hasExactZeroReplies || Boolean(latestReplyAt && isAtOrBeforeTs(latestReplyAt, handoffAt)));

    if (!provablyFresh) {
      needsScan.push(root.id);
    }
  }

  let incomplete = false;
  if (needsScan.length > 0) {
    const fetched = await Promise.allSettled(needsScan.map((id) => b.thread(id)));
    for (const r of fetched) {
      if (r.status !== "fulfilled" || !r.value) {
        incomplete = true;
        continue;
      }
      const msgs = [
        r.value.message,
        ...(Array.isArray(r.value.replies) ? r.value.replies : []),
      ];
      for (const msg of msgs) {
        if (!msg || !Array.isArray(msg.attachments)) continue;
        for (const att of msg.attachments) {
          if (att?.name !== expectedName || typeof att.id !== "string") continue;
          const when = String(msg.createdAt || "");
          if (!best || isNewerTs(when, best.when)) {
            best = { when, attId: att.id };
          }
        }
      }
    }
  }

  return { best, incomplete };
}

function formatThreadSummary(t) {
  const m = t?.message;
  if (!m) return "";
  const firstLine = String(m.text || "").split("\n")[0];
  const state = m.labels?.state ? ` [${m.labels.state}]` : "";
  const replies =
    typeof t.replies === "number" ? ` (${t.replies} ${t.replies === 1 ? "reply" : "replies"})` : "";
  return `  ${m.id}${state} ${firstLine}${replies}`;
}

async function printRecentThreads(b, channel, limit = 8) {
  try {
    const res = await b.threads({ channel, limit });
    const list = Array.isArray(res?.threads) ? res.threads : [];
    for (const t of list) {
      const line = formatThreadSummary(t);
      if (line) console.log(line);
    }
  } catch (err) {
    console.log(`board: could not read ${channel}: ${errMsg(err)}`);
  }
}

const PARSE_VALUE_FLAGS = new Set([
  "--channel",
  "--seat",
  "--project",
  "--role",
  "--runtime",
  "--launch-id",
  "--expect-launch",
  "--attach",
  "--id",
  "--limit",
  "--label",
  "--machine",
  "--tier",
  "--root",
  "--cap",
  "--repo",
  "--os",
  "--cli",
  "--wait",
  "--after",
  "--mark-read",
  "--older-than",
  "--done-older-than",
]);

function expandEqualsFlags(rawArgv) {
  const expanded = [];
  for (const a of rawArgv) {
    if (typeof a === "string" && a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        const flag = a.slice(0, eq);
        if (PARSE_VALUE_FLAGS.has(flag)) {
          expanded.push(flag, a.slice(eq + 1));
          continue;
        }
      }
    }
    expanded.push(a);
  }
  return expanded;
}

function parseArgs(rawArgv) {
  const argv = expandEqualsFlags(rawArgv);
  const args = [];
  const opts = {
    dry: false,
    noSync: false,
    json: false,
    force: false,
    stdout: false,
    unread: false,
    channel: null,
    seat: null,
    project: null,
    role: null,
    runtime: null,
    launchId: null,
    expectLaunch: null,
    expectLaunchSupplied: false,
    ifOpen: false,
    keepHandoff: false,
    attach: null,
    id: null,
    limit: 20,
    labels: {},
    machine: null,
    tier: null,
    roots: [],
    caps: [],
    repo: null,
    os: null,
    cli: null,
    wait: null,
    after: null,
    markRead: null,
    olderThan: null,
    doneOlderThan: null,
    includeCos: false,
    apply: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") {
      opts.dry = true;
    } else if (a === "--no-sync") {
      opts.noSync = true;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--force") {
      opts.force = true;
    } else if (a === "--stdout") {
      opts.stdout = true;
    } else if (a === "--unread") {
      opts.unread = true;
    } else if (a === "--include-cos") {
      opts.includeCos = true;
    } else if (a === "--apply") {
      opts.apply = true;
    } else if (a === "--if-open") {
      opts.ifOpen = true;
    } else if (a === "--keep-handoff") {
      opts.keepHandoff = true;
    } else if (a === "--channel" && i + 1 < argv.length) {
      opts.channel = argv[++i];
    } else if (a === "--seat" && i + 1 < argv.length) {
      opts.seat = argv[++i];
    } else if (a === "--project" && i + 1 < argv.length) {
      opts.project = argv[++i];
    } else if (a === "--role" && i + 1 < argv.length) {
      opts.role = argv[++i];
    } else if (a === "--runtime" && i + 1 < argv.length) {
      opts.runtime = argv[++i];
    } else if (a === "--launch-id" && i + 1 < argv.length) {
      opts.launchId = argv[++i];
    } else if (a === "--expect-launch") {
      opts.expectLaunchSupplied = true;
      opts.expectLaunch = i + 1 < argv.length ? argv[++i] : "";
    } else if (a === "--attach" && i + 1 < argv.length) {
      opts.attach = argv[++i];
    } else if (a === "--id" && i + 1 < argv.length) {
      opts.id = argv[++i];
    } else if (a === "--limit" && i + 1 < argv.length) {
      const n = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(n) && n > 0) opts.limit = n;
    } else if (a === "--label" && i + 1 < argv.length) {
      const kv = argv[++i];
      const eq = kv.indexOf("=");
      if (eq > 0) opts.labels[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (a === "--machine" && i + 1 < argv.length) {
      opts.machine = argv[++i];
    } else if (a === "--tier" && i + 1 < argv.length) {
      opts.tier = argv[++i];
    } else if (a === "--root" && i + 1 < argv.length) {
      opts.roots.push(argv[++i]);
    } else if (a === "--cap" && i + 1 < argv.length) {
      opts.caps.push(argv[++i]);
    } else if (a === "--repo" && i + 1 < argv.length) {
      opts.repo = argv[++i];
    } else if (a === "--os" && i + 1 < argv.length) {
      opts.os = argv[++i];
    } else if (a === "--cli" && i + 1 < argv.length) {
      opts.cli = argv[++i];
    } else if (a === "--wait") {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) opts.wait = argv[++i];
      else opts.flagError = "--wait requires a duration value (e.g. 30m)";
    } else if (a === "--after") {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) opts.after = argv[++i];
      else opts.flagError = "--after requires a cursor value";
    } else if (a === "--mark-read") {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) opts.markRead = argv[++i];
      else opts.flagError = "--mark-read requires a thread or message ID";
    } else if (a === "--older-than") {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) opts.olderThan = argv[++i];
      else opts.flagError = "--older-than requires a duration (e.g. 7d, 48h)";
    } else if (a === "--done-older-than") {
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) opts.doneOlderThan = argv[++i];
      else opts.flagError = "--done-older-than requires a duration (e.g. 24h, 12h)";
    } else {
      args.push(a);
    }
  }
  return { args, opts };
}

const VALID_LAUNCH_ID = /^[A-Za-z0-9_-]{1,64}$/;

function sanitizeLaunchId(raw) {
  const s = String(raw || "").trim();
  return VALID_LAUNCH_ID.test(s) ? s : null;
}

function resolveEffectiveLaunchId(opts, seat, runtime) {
  if (opts?.launchId) return sanitizeLaunchId(opts.launchId);
  if (runtime === "claude") return null;
  const envSeat = String(process.env.AGENT_KIT_SEAT || "").trim();
  if (envSeat && envSeat === seat) {
    return sanitizeLaunchId(process.env.AGENT_KIT_LAUNCH_ID);
  }
  return null;
}

async function cmdCheckin(ctx) {
  const { opts, channel, seat, role, runtime, machine, tf, dry } = ctx;
  const me = { role, machine };
  const stamp = formatClock();
  const profile = profileSlug(seat);
  const text = cardText(seat, "working", "checked in", me);
  const runtimeLabel = runtime && runtime !== "claude" ? runtime : null;
  const launchId = resolveEffectiveLaunchId(opts, seat, runtime);
  const baseLabels = {
    state: "working",
    seat,
    machine,
    ...(runtimeLabel ? { runtime: runtimeLabel } : {}),
    ...(launchId ? { launch_id: launchId } : {}),
  };

  if (dry) {
    console.log(`would lookup open thread in ${channel} for seat=${seat}`);
    console.log("would post a fresh card instead if the open one started on an earlier day");
    console.log(
      `would post ${channel} ${text} --as ${profile} labels=state=working,seat=${seat},machine=${machine}${runtimeLabel ? `,runtime=${runtimeLabel}` : ""}${launchId ? `,launch_id=${launchId}` : ""}`,
    );
    console.log(`would read ${channel} --limit 8`);
    return;
  }

  const emitJson = (payload) => {
    if (opts.json) console.log(JSON.stringify(payload));
  };

  const b = await openBoard();
  if (!b) {
    emitJson({ ok: false, error: "board not configured" });
    return;
  }
  const client = b.as(profile);

  const lookup = await findOpenSeatThreads(b, channel, seat);
  if (!lookup.ok) {
    if (opts.json) emitJson({ ok: false, error: `could not check open threads: ${errMsg(lookup.error)}` });
    else console.log(`board: check-in skipped (could not check open threads: ${errMsg(lookup.error)})`);
    return;
  }
  const expectLaunch = sanitizeLaunchId(opts.expectLaunch);
  if (opts.expectLaunchSupplied) {
    if (!expectLaunch) {
      if (opts.json) emitJson({ ok: false, error: "invalid --expect-launch value" });
      else console.log("board: check-in skipped (invalid --expect-launch value)");
      return;
    }
    if (lookup.threads.length > 0) {
      const currentOwner = lookup.threads[0].message.labels?.launch_id || "";
      if (currentOwner !== expectLaunch) {
        if (opts.json) {
          emitJson({
            ok: false,
            skipped: true,
            error: `open thread owned by another launch (${currentOwner || "claude"})`,
          });
        } else {
          console.log(
            `board: ${seat} has an open thread owned by another session; skipping conditional check-in`,
          );
        }
        return;
      }
    }
  }
  const today = lookup.threads.filter((t) => !startedBeforeToday(t.message));
  const earlier = lookup.threads.filter((t) => startedBeforeToday(t.message));
  // Today's card is reused, and any earlier ones close as duplicates; with none from
  // today, the seat moves to a fresh card so it shows where new threads do.
  let openThreads = today.length > 0 ? [...today, ...earlier] : [];
  let threadId = null;
  let action = "created";
  let scan = null;
  if (openThreads.length === 0 && earlier.length > 0) {
    scan = await scanEarlierCards(b, earlier, seat);
    if (!scan) openThreads = earlier;
  }

  const isLabelConflict = (err) => {
    const code = err?.code || "";
    const status = err?.status;
    return status === 409 || code === "label_conflict" || /label_conflict|409/i.test(errMsg(err));
  };

  let createFresh = false;
  if (openThreads.length === 0 && earlier.length > 0) {
    try {
      const msg = await rollOverToFreshCard(client, channel, seat, me, earlier, scan, {
        text,
        labels: baseLabels,
      });
      threadId = msg?.id || null;
      action = "rolled_over";
      if (threadId) {
        writeThreadFile(tf, {
          channel,
          thread: threadId,
          at: stamp,
          role,
          machine,
          state: "working",
          ...(runtimeLabel ? { runtime: runtimeLabel } : {}),
          ...(launchId ? { launchId } : {}),
        });
      }
      if (!opts.json) console.log(`board: ${seat} checked in on ${channel} (a fresh card for today)`);
    } catch (err) {
      if (opts.json) emitJson({ ok: false, error: errMsg(err) });
      else console.log(`board: check-in failed: ${errMsg(err)}`);
      return;
    }
  } else if (openThreads.length > 0) {
    // Reuse the newest open thread (works seamlessly across Mini <-> Air and restarts).
    const primaryThread = openThreads[0];
    const primary = primaryThread.message;
    threadId = primary.id;
    action = "resumed";
    const prevLabels = primary.labels || {};
    const dups = openThreads.slice(1);
    const prevClosedNorm = String(prevLabels.closed || "").trim().toLowerCase();
    const prevStateNorm = String(prevLabels.state || "").trim().toLowerCase();

    // Same-day guarded hook re-checkin (e.g. local thread cache went missing or was wiped after
    // pre-launch checkin already opened the card): repair local threadFile without emitting a
    // duplicate "checked in" reply or overwriting active state (such as `blocked` or `done`).
    if (
      opts.expectLaunchSupplied &&
      expectLaunch &&
      !startedBeforeToday(primary) &&
      dups.length === 0 &&
      prevLabels.launch_id === expectLaunch &&
      prevClosedNorm !== "true" &&
      prevStateNorm !== "off" &&
      prevStateNorm !== "closed"
    ) {
      const recordedRuntime =
        runtimeLabel || (runtime === "claude" ? null : normalizeRuntime(prevLabels.runtime));
      writeThreadFile(tf, {
        channel,
        thread: threadId,
        at: stamp,
        role,
        machine,
        state: prevLabels.state || "working",
        ...(recordedRuntime && recordedRuntime !== "claude" ? { runtime: recordedRuntime } : {}),
        launchId: expectLaunch,
      });
      if (opts.json) {
        emitJson({
          ok: true,
          seat,
          channel,
          thread: threadId,
          threadFile: tf,
          action: "already_open",
          launchId: expectLaunch,
        });
        return;
      }
      console.log(`board: ${seat} already checked in on ${channel} (${threadId}); refreshed local cache`);
      return;
    }

    const labelSet = {};
    const labelUnset = [];
    if (prevLabels.state !== "working") labelSet.state = "working";
    if (prevLabels.machine !== machine) labelSet.machine = machine;
    if (runtimeLabel && prevLabels.runtime !== runtimeLabel) {
      labelSet.runtime = runtimeLabel;
    } else if (runtime === "claude" && prevLabels.runtime) {
      labelUnset.push("runtime");
    }
    if (launchId && prevLabels.launch_id !== launchId) {
      labelSet.launch_id = launchId;
    } else if (!launchId && runtime === "claude" && prevLabels.launch_id) {
      labelUnset.push("launch_id");
    }

    // Preserve any newer handoff from duplicate open threads BEFORE superseding them.
    let canCloseDups = true;
    if (dups.length > 0) {
      const [primaryScan, dupScan] = await Promise.all([
        findLatestHandoffForThreads(b, [primaryThread], seat),
        findLatestHandoffForThreads(b, dups, seat),
      ]);
      if (primaryScan.incomplete || dupScan.incomplete) {
        canCloseDups = false;
        if (!opts.json) console.log("board: could not inspect all open threads for handoffs; leaving duplicates open");
      } else {
        const primaryHandoff = primaryScan.best;
        const dupHandoff = dupScan.best;
        if (dupHandoff && (!primaryHandoff || isNewerTs(dupHandoff.when, primaryHandoff.when))) {
          labelSet.handoff_att = dupHandoff.attId;
          labelSet.handoff_at = dupHandoff.when || new Date().toISOString();
        }
      }
    }

    // Write primary labels FIRST with a closed/owner precondition and verify success before
    // replying, editing, or closing duplicates so a concurrent checkout cannot leave us writing
    // `state=working` onto a freshly closed thread.
    let labelOk = true;
    if (Object.keys(labelSet).length > 0 || labelUnset.length > 0) {
      try {
        const labelPatch = {
          if: {
            closed: prevLabels.closed ?? null,
            launch_id: prevLabels.launch_id ?? null,
          },
        };
        if (Object.keys(labelSet).length > 0) labelPatch.set = labelSet;
        if (labelUnset.length > 0) labelPatch.unset = labelUnset;
        await client.label(threadId, labelPatch);
      } catch (err) {
        if (isLabelConflict(err)) {
          let reReadLabels = null;
          try {
            const latest = await b.thread(threadId);
            reReadLabels = latest?.message?.labels || null;
          } catch {
            // Leave reReadLabels null so we fail closed below without mutating another owner's card.
          }
          const latestClosed =
            reReadLabels !== null &&
            (String(reReadLabels.closed || "").trim().toLowerCase() === "true" ||
              ["off", "closed"].includes(String(reReadLabels.state || "").trim().toLowerCase()));
          if (latestClosed) {
            threadId = null;
            action = "created";
            createFresh = true;
          } else {
            const currentOwner = reReadLabels?.launch_id || "another session";
            if (opts.json) {
              emitJson({
                ok: false,
                skipped: true,
                error: `open thread modified or reclaimed concurrently (${currentOwner})`,
              });
            } else {
              console.log(
                `board: ${seat} thread ${threadId} modified or reclaimed concurrently; skipping check-in`,
              );
            }
            return;
          }
        } else {
          labelOk = false;
          canCloseDups = false;
          if (!opts.json) console.log(`board: resumed with warning: ${errMsg(err)}`);
        }
      }
    }

    if (!createFresh) {
      const ops = [
        client.reply(threadId, { text: `[${seat}] checked in on ${machine}` }),
        client.edit(threadId, text),
      ];
      // Close extra stale open duplicates only after primary handoff carry-forward succeeded.
      if (canCloseDups) {
        for (const dup of dups) {
          ops.push(
            client.label(dup.message.id, { set: { state: "off", closed: "true" } }),
            client.edit(dup.message.id, cardText(seat, "off", "superseded by new check-in", me)),
          );
        }
      }
      const results = await Promise.allSettled(ops);
      const failed = results.find((r) => r.status === "rejected");
      if (failed && !opts.json) {
        console.log(`board: resumed with warning: ${errMsg(failed.reason)}`);
      }
      const recordedState = labelOk ? "working" : prevLabels.state || "working";
      const recordedRuntime =
        runtimeLabel || (runtime === "claude" ? null : normalizeRuntime(prevLabels.runtime));
      const recordedLaunchId = labelOk ? launchId : prevLabels.launch_id || null;
      writeThreadFile(tf, {
        channel,
        thread: threadId,
        at: stamp,
        role,
        machine,
        state: recordedState,
        ...(recordedRuntime && recordedRuntime !== "claude" ? { runtime: recordedRuntime } : {}),
        ...(recordedLaunchId ? { launchId: recordedLaunchId } : {}),
      });
      if (opts.json) {
        emitJson({
          ok: labelOk,
          seat,
          channel,
          thread: threadId,
          threadFile: tf,
          action,
          ...(recordedLaunchId ? { launchId: recordedLaunchId } : {}),
          ...(labelOk ? {} : { error: "could not update primary labels" }),
        });
        return;
      }
      console.log(`board: ${seat} checked in on ${channel} (resumed ${threadId})`);
    }
  } else {
    createFresh = true;
  }

  if (createFresh) {
    try {
      const msg = await client.post(channel, {
        text,
        labels: baseLabels,
      });
      threadId = msg?.id || null;
      if (threadId) {
        writeThreadFile(tf, {
          channel,
          thread: threadId,
          at: stamp,
          role,
          machine,
          state: "working",
          ...(runtimeLabel ? { runtime: runtimeLabel } : {}),
          ...(launchId ? { launchId } : {}),
        });
      } else if (!opts.json) {
        console.log("board: the check-in posted, but its id was missing; status posts will start new threads");
      }
      if (!opts.json) console.log(`board: ${seat} checked in on ${channel}`);
    } catch (err) {
      if (opts.json) emitJson({ ok: false, error: errMsg(err) });
      else console.log(`board: check-in failed: ${errMsg(err)}`);
      return;
    }
  }

  if (opts.json) {
    emitJson({
      ok: Boolean(threadId),
      seat,
      channel,
      thread: threadId,
      threadFile: tf,
      action,
      ...(launchId ? { launchId } : {}),
    });
    return;
  }

  await printRecentThreads(b, channel, 8);
}

async function cmdStatus(ctx) {
  const { args, opts, channel, home, elsewhere, seat, role, runtime, machine, known, tf, dry } = ctx;
  const state = args[1] || "";
  const line = args[2] || "";
  if (!STATES.has(state) || !line) {
    console.log(`board: status needs a state (${[...STATES].sort().join(", ")}) and a line`);
    return;
  }

  const attachFile =
    opts.attach && existsSync(opts.attach) && statSync(opts.attach).isFile() ? opts.attach : null;
  if (opts.attach && !attachFile) {
    console.log(`board: ${opts.attach} is not a file, so the post goes without it`);
  }

  const profile = profileSlug(seat);

  if (elsewhere) {
    if (attachFile) {
      console.log(`board: an attachment goes only on the seat's own thread; the note on ${channel} goes without it`);
    }
    if (dry) {
      console.log(
        `would post ${channel} [${seat}] ${line} --as ${profile} labels=kind=note,from=${seat}`,
      );
      return;
    }
    const b = await openBoard();
    if (!b) return;
    try {
      await b.as(profile).post(channel, {
        text: `[${seat}] ${line}`,
        labels: { kind: "note", from: seat },
        ...(opts.id ? { id: opts.id } : {}),
        ...(opts.noSync ? { noSync: true } : {}),
      });
      console.log(`board: posted on ${channel}`);
    } catch (err) {
      console.log(`board: post failed: ${errMsg(err)}`);
    }
    return;
  }

  const info = { role: known.role || role, machine: known.machine || machine };
  const effectiveRuntime = runtime || normalizeRuntime(known.runtime);
  const runtimeLabel = effectiveRuntime && effectiveRuntime !== "claude" ? effectiveRuntime : null;
  const card = cardText(seat, state, line, info);
  let threadId = known.thread || null;

  if (dry) {
    if (attachFile) console.log(`would upload ${attachFile}`);
    if (threadId) {
      console.log(`would reply ${threadId} [${seat}] ${line} --as ${profile}${opts.noSync ? " --no-sync" : ""}`);
      if (state !== "off") console.log("would post a fresh card instead if that card started on an earlier day");
      console.log(`would edit ${threadId} ${card} --as ${profile}`);
      const labelKeys = [];
      if (known.state !== state) labelKeys.push(`state=${state}`);
      if (runtimeLabel && known.runtime !== runtimeLabel) labelKeys.push(`runtime=${runtimeLabel}`);
      if (attachFile && basename(attachFile) === `${seatFileSlug(seat)}.md`) {
        labelKeys.push("handoff_att=<uploaded>", "handoff_at=<timestamp>");
      }
      if (labelKeys.length > 0) {
        console.log(`would label ${threadId} ${labelKeys.join(" ")} --as ${profile}`);
      }
    } else {
      console.log(
        `would post ${home} ${card} --as ${profile} labels=state=${state},seat=${seat},machine=${machine}${runtimeLabel ? `,runtime=${runtimeLabel}` : ""}`,
      );
    }
    return;
  }

  const explicitExpect = sanitizeLaunchId(opts.expectLaunch);
  if (opts.expectLaunchSupplied && !explicitExpect) {
    console.log("board: invalid --expect-launch value; skipping status");
    return;
  }

  const b = await openBoard();
  if (!b) return;
  const client = b.as(profile);

  const envLaunchId = resolveEffectiveLaunchId(opts, seat, effectiveRuntime);
  const guardLaunchId = explicitExpect || (!opts.launchId ? envLaunchId : null);

  // Verify the live open thread on Board so a stale local cache from another Mac's
  // checkout/checkin never writes onto a closed thread or leaves the active root stale.
  let prevState = known.state || null;
  let remoteMachine = null;
  let remoteRuntime = null;
  let remoteLaunchId = null;
  const lookup = await findOpenSeatThreads(b, home, seat);
  let ownedThreads = lookup.ok ? lookup.threads : [];
  if (lookup.ok) {
    if (guardLaunchId && lookup.threads.length > 0) {
      ownedThreads = lookup.threads.filter(
        (t) => (t.message.labels?.launch_id || "") === guardLaunchId,
      );
      if (ownedThreads.length === 0) {
        console.log(
          `board: status skipped (${seat} is currently owned by another session, not launch ${guardLaunchId})`,
        );
        return;
      }
    }
    const liveMatch = threadId ? ownedThreads.find((t) => t.message.id === threadId) : null;
    if (liveMatch) {
      prevState = liveMatch.message.labels?.state || null;
      remoteMachine = liveMatch.message.labels?.machine || null;
      remoteRuntime = liveMatch.message.labels?.runtime || null;
      remoteLaunchId = liveMatch.message.labels?.launch_id || null;
    } else if (ownedThreads.length > 0) {
      const live = ownedThreads[0].message;
      threadId = live.id;
      prevState = live.labels?.state || null;
      remoteMachine = live.labels?.machine || null;
      remoteRuntime = live.labels?.runtime || null;
      remoteLaunchId = live.labels?.launch_id || null;
      info.machine = machine;
    } else {
      // Cached thread was closed elsewhere (or offline startup); start a fresh open thread.
      threadId = null;
      prevState = null;
      info.machine = machine;
    }
  } else {
    // Never mutate an unvalidated local cache when live lookup fails (the cached thread
    // may already be closed on another Mac).
    console.log(`board: status skipped (could not verify open threads: ${errMsg(lookup.error)})`);
    return;
  }

  let rollFrom = null;
  let rollScan = null;
  if (threadId && state !== "off") {
    const liveRoot = ownedThreads.find((t) => t.message.id === threadId)?.message;
    if (liveRoot && startedBeforeToday(liveRoot)) {
      const todayCard = ownedThreads.find((t) => !startedBeforeToday(t.message))?.message;
      if (todayCard) {
        // Another Mac (or same owner) already started today's card: post there.
        threadId = todayCard.id;
        prevState = todayCard.labels?.state || null;
        remoteMachine = todayCard.labels?.machine || null;
        remoteRuntime = todayCard.labels?.runtime || null;
        remoteLaunchId = todayCard.labels?.launch_id || null;
      } else {
        const earlier = ownedThreads.filter((t) => startedBeforeToday(t.message));
        rollScan = await scanEarlierCards(b, earlier, seat);
        if (rollScan) {
          rollFrom = earlier;
          threadId = null;
          info.machine = machine;
        }
      }
    }
  }

  const carriedLaunchId =
    effectiveRuntime === "claude"
      ? null
      : envLaunchId || sanitizeLaunchId(remoteLaunchId) || sanitizeLaunchId(known.launchId);

  const liveCard = cardText(seat, state, line, info);

  let uploaded = null;
  let attachBuf = null;
  if (attachFile) {
    try {
      attachBuf = readFileSync(attachFile);
      uploaded = await client.upload({
        data: new Uint8Array(attachBuf),
        name: basename(attachFile),
      });
    } catch (err) {
      console.log(`board: attachment upload failed (${errMsg(err)}); posting without it`);
    }
  }

  const hmf = handoffMetaFile(ctx.project, seat);
  const isSeatHandoff = Boolean(uploaded && uploaded.name === `${seatFileSlug(seat)}.md`);

  if (!threadId) {
    const labels = {
      state,
      seat,
      machine,
      ...(runtimeLabel ? { runtime: runtimeLabel } : {}),
      ...(carriedLaunchId ? { launch_id: carriedLaunchId } : {}),
    };
    if (isSeatHandoff) {
      labels.handoff_att = uploaded.id;
      labels.handoff_at = new Date().toISOString();
    }
    try {
      const post = {
        text: liveCard,
        labels,
        ...(uploaded ? { attachments: [uploaded.id] } : {}),
        ...(opts.id ? { id: opts.id } : {}),
        ...(opts.noSync ? { noSync: true } : {}),
      };
      const msg = rollFrom
        ? await rollOverToFreshCard(client, home, seat, info, rollFrom, rollScan, post)
        : await client.post(home, post);
      if (msg?.id) {
        writeThreadFile(tf, {
          channel: home,
          thread: msg.id,
          at: formatClock(),
          role: info.role,
          machine,
          state,
          ...(runtimeLabel ? { runtime: runtimeLabel } : {}),
          ...(carriedLaunchId ? { launchId: carriedLaunchId } : {}),
        });
      }
      if (isSeatHandoff && attachBuf) {
        writeThreadFile(hmf, {
          attId: uploaded.id,
          at: labels.handoff_at,
          sha256: sha256Hex(attachBuf),
        });
      }
      console.log(`board: ${state} posted`);
    } catch (err) {
      console.log(`board: post failed: ${errMsg(err)}`);
    }
    return;
  }

  // Reply never carries state= or seat= labels (root-only state labels keep filtering exact).
  const replyOpts = {
    text: `[${seat}] ${line}`,
    ...(uploaded ? { attachments: [uploaded.id] } : {}),
    ...(opts.id ? { id: opts.id } : {}),
    ...(opts.noSync ? { noSync: true } : {}),
  };

  const labelSet = {};
  const labelUnset = [];
  if (prevState !== state) labelSet.state = state;
  if (remoteMachine && remoteMachine !== machine) labelSet.machine = machine;
  if (runtimeLabel && remoteRuntime !== runtimeLabel) {
    labelSet.runtime = runtimeLabel;
  } else if (effectiveRuntime === "claude" && remoteRuntime) {
    labelUnset.push("runtime");
  }
  if (envLaunchId && (!remoteLaunchId || (opts.launchId && remoteLaunchId !== envLaunchId))) {
    labelSet.launch_id = envLaunchId;
  } else if (effectiveRuntime === "claude" && remoteLaunchId) {
    labelUnset.push("launch_id");
  }

  let labelOk = true;
  if (uploaded) {
    // When attaching a handoff, post the reply first so handoff_at matches its exact timestamp.
    let replyMsg;
    try {
      replyMsg = await client.reply(threadId, replyOpts);
    } catch (err) {
      console.log(`board: post failed: ${errMsg(err)}`);
      return;
    }
    if (isSeatHandoff) {
      labelSet.handoff_att = uploaded.id;
      labelSet.handoff_at = replyMsg?.createdAt || new Date().toISOString();
    }
    const updateOps = [client.edit(threadId, liveCard)];
    let labelIdx = -1;
    if (Object.keys(labelSet).length > 0 || labelUnset.length > 0) {
      labelIdx = updateOps.length;
      const patch = {};
      if (Object.keys(labelSet).length > 0) patch.set = labelSet;
      if (labelUnset.length > 0) patch.unset = labelUnset;
      updateOps.push(client.label(threadId, patch));
    }
    const settled = await Promise.allSettled(updateOps);
    if (labelIdx !== -1 && settled[labelIdx].status === "rejected") {
      labelOk = false;
    }
    if (isSeatHandoff && attachBuf) {
      writeThreadFile(hmf, {
        attId: uploaded.id,
        at: labelSet.handoff_at,
        sha256: sha256Hex(attachBuf),
      });
    }
    for (const r of settled) {
      if (r.status === "rejected") {
        console.log(`board: could not update the card: ${errMsg(r.reason)}`);
      }
    }
  } else {
    // No attachment: run reply, card edit, and conditional label update in parallel.
    const ops = [client.reply(threadId, replyOpts), client.edit(threadId, liveCard)];
    let labelIdx = -1;
    if (Object.keys(labelSet).length > 0 || labelUnset.length > 0) {
      labelIdx = ops.length;
      const patch = {};
      if (Object.keys(labelSet).length > 0) patch.set = labelSet;
      if (labelUnset.length > 0) patch.unset = labelUnset;
      ops.push(client.label(threadId, patch));
    }
    const settled = await Promise.allSettled(ops);
    if (settled[0].status === "rejected") {
      console.log(`board: post failed: ${errMsg(settled[0].reason)}`);
      return;
    }
    if (labelIdx !== -1 && settled[labelIdx].status === "rejected") {
      labelOk = false;
    }
    for (const r of settled.slice(1)) {
      if (r.status === "rejected") {
        console.log(`board: could not update the card: ${errMsg(r.reason)}`);
      }
    }
  }

  const recordedRuntime =
    runtimeLabel || (effectiveRuntime === "claude" ? null : normalizeRuntime(remoteRuntime));
  const recordedLaunchId =
    effectiveRuntime === "claude"
      ? null
      : labelOk
        ? sanitizeLaunchId(labelSet.launch_id || remoteLaunchId || carriedLaunchId)
        : sanitizeLaunchId(remoteLaunchId || known.launchId);
  writeThreadFile(tf, {
    channel: home,
    thread: threadId,
    at: known.at || formatClock(),
    role: info.role,
    machine,
    state: labelOk ? state : prevState || known.state || "working",
    ...(recordedRuntime && recordedRuntime !== "claude" ? { runtime: recordedRuntime } : {}),
    ...(recordedLaunchId ? { launchId: recordedLaunchId } : {}),
  });
  console.log(`board: ${state} posted`);
}

function archiveLocalHandoff(project, seat) {
  const fileSeat = seatFileSlug(seat);
  const handoff = join(HANDOFFS, project, `${fileSeat}.md`);
  if (!existsSync(handoff)) return;
  const closedDir = join(HANDOFFS, project, "closed");
  mkdirSync(closedDir, { recursive: true });
  const stamp = formatArchiveStamp();
  let dest = join(closedDir, `${stamp}-${fileSeat}.md`);
  let n = 2;
  while (existsSync(dest)) {
    dest = join(closedDir, `${stamp}-${fileSeat}-${n}.md`);
    n++;
  }
  renameSync(handoff, dest);
  console.log(`board: handoff moved to ${dest}`);
}

async function cmdCheckout(ctx) {
  const { args, opts, channel, home, elsewhere, project, seat, role, runtime, machine, known, tf, dry } = ctx;
  if (elsewhere) {
    console.log(`board: check-out is on the seat's own thread; ${channel} is left as it is`);
  }
  const line = args[1] || "checked out";
  const stamp = formatClock();
  const profile = profileSlug(seat);
  const info = { role: known.role || role, machine: known.machine || machine };
  const effectiveRuntime = runtime || normalizeRuntime(known.runtime);
  const runtimeLabel = effectiveRuntime && effectiveRuntime !== "claude" ? effectiveRuntime : null;
  const card = cardText(seat, "off", line, info);
  let threadId = known.thread || null;

  if (dry) {
    if (threadId) {
      console.log(`would reply ${threadId} [${seat}] ${line} · ${stamp} --as ${profile}`);
      console.log(`would edit ${threadId} ${card} --as ${profile}`);
      console.log(`would label ${threadId} state=off closed=true --as ${profile}`);
    } else if (opts.ifOpen) {
      console.log(`would skip checkout for ${seat} on ${home} if no open thread exists (--if-open)`);
    } else {
      console.log(
        `would post ${home} ${card} --as ${profile} labels=state=off,seat=${seat},closed=true${runtimeLabel ? `,runtime=${runtimeLabel}` : ""}`,
      );
    }
    return;
  }

  const b = await openBoard();
  if (!b) return;
  const client = b.as(profile);

  const explicitExpect = sanitizeLaunchId(opts.expectLaunch);
  if (opts.expectLaunchSupplied && !explicitExpect) {
    console.log("board: invalid --expect-launch value; skipping checkout");
    return;
  }
  const envLaunchId = resolveEffectiveLaunchId(opts, seat, effectiveRuntime);
  const expectLaunch = explicitExpect || (!opts.launchId ? envLaunchId : null);
  let extraOpen = [];
  let otherOpenCount = 0;
  let primaryPrevClosed = null;
  const closedThreadIds = new Set();
  const lookup = await findOpenSeatThreads(b, home, seat);
  if (lookup.ok) {
    if (expectLaunch) {
      const owned = lookup.threads.filter((t) => (t.message.labels?.launch_id || "") === expectLaunch);
      otherOpenCount = lookup.threads.length - owned.length;
      if (owned.length === 0) {
        console.log(
          `board: ${seat} has no open thread owned by launch ${expectLaunch}; skipping checkout`,
        );
        return;
      }
      threadId = owned[0].message.id;
      primaryPrevClosed = owned[0].message.labels?.closed ?? null;
      extraOpen = owned.slice(1);
    } else {
      const liveMatch = threadId ? lookup.threads.find((t) => t.message.id === threadId) : null;
      if (liveMatch) {
        extraOpen = lookup.threads.filter((t) => t.message.id !== threadId);
      } else if (lookup.threads.length > 0) {
        threadId = lookup.threads[0].message.id;
        extraOpen = lookup.threads.slice(1);
      } else if (threadId) {
        // Locally cached thread was already closed on another Mac.
        try {
          unlinkSync(tf);
        } catch {
          // already absent
        }
        archiveLocalHandoff(project, seat);
        console.log(`board: ${seat} already checked out`);
        return;
      } else if (opts.ifOpen) {
        console.log(`board: ${seat} has no open thread; nothing to check out`);
        return;
      } else {
        threadId = null;
      }
    }
  } else {
    console.log(`board: check-out skipped (could not verify open threads: ${errMsg(lookup.error)})`);
    return;
  }

  if (threadId && expectLaunch) {
    // Atomic CAS on launch_id + closed before posting any reply or editing the card,
    // preventing concurrent checkouts from posting duplicate replies and preventing a
    // stale launch from closing a card reclaimed by a newer launch.
    const isConflict = (err) => {
      const code = err?.code || "";
      const status = err?.status;
      return status === 409 || code === "label_conflict" || /label_conflict|409/i.test(errMsg(err));
    };
    try {
      await client.label(threadId, {
        if: { launch_id: expectLaunch, closed: primaryPrevClosed },
        set: { state: "off", closed: "true" },
      });
    } catch (err) {
      if (isConflict(err)) {
        console.log(
          `board: ${seat} thread ${threadId} already closed or reclaimed by another session; skipping checkout`,
        );
        return;
      }
      console.log(
        `board: check-out incomplete: could not close thread label (${errMsg(err)}); keeping local state`,
      );
      return;
    }
    closedThreadIds.add(threadId);

    const postOps = [
      client.reply(threadId, { text: `[${seat}] ${line} · ${stamp}` }),
      client.edit(threadId, card),
    ];
    const [replyRes, editRes] = await Promise.allSettled(postOps);
    if (editRes.status === "rejected") {
      console.log(`board: could not update the card: ${errMsg(editRes.reason)}`);
    }
    if (replyRes.status === "rejected") {
      console.log(`board: check-out closed the thread, but the reply failed: ${errMsg(replyRes.reason)}`);
    }

    for (const dup of extraOpen) {
      const dupPrevClosed = dup.message.labels?.closed ?? null;
      try {
        await client.label(dup.message.id, {
          if: { launch_id: expectLaunch, closed: dupPrevClosed },
          set: { state: "off", closed: "true" },
        });
        closedThreadIds.add(dup.message.id);
        try {
          await client.edit(dup.message.id, card);
        } catch (editErr) {
          console.log(`board: could not update duplicate card: ${errMsg(editErr)}`);
        }
      } catch (dupErr) {
        if (isConflict(dupErr)) continue;
        console.log(
          `board: check-out incomplete: could not close duplicate thread label (${errMsg(dupErr)}); keeping local state`,
        );
        return;
      }
    }
  } else if (threadId) {
    const ops = [
      client.reply(threadId, { text: `[${seat}] ${line} · ${stamp}` }),
      client.edit(threadId, card),
      client.label(threadId, { set: { state: "off", closed: "true" } }),
    ];
    const dupLabelIndices = [];
    for (const dup of extraOpen) {
      dupLabelIndices.push(ops.length);
      ops.push(
        client.label(dup.message.id, { set: { state: "off", closed: "true" } }),
        client.edit(dup.message.id, card),
      );
    }
    const results = await Promise.allSettled(ops);
    const [replyRes, editRes, labelRes] = results;
    if (editRes.status === "rejected") {
      console.log(`board: could not update the card: ${errMsg(editRes.reason)}`);
    }
    const failedDupLabels = dupLabelIndices
      .map((idx) => results[idx])
      .filter((r) => r.status === "rejected");
    if (labelRes.status === "rejected" || failedDupLabels.length > 0) {
      const reason =
        labelRes.status === "rejected"
          ? errMsg(labelRes.reason)
          : errMsg(failedDupLabels[0].reason);
      console.log(
        `board: check-out incomplete: could not close all open thread labels (${reason}); keeping local state`,
      );
      return;
    }
    if (replyRes.status === "rejected") {
      console.log(`board: check-out closed the thread, but the reply failed: ${errMsg(replyRes.reason)}`);
    }
    closedThreadIds.add(threadId);
    for (const dup of extraOpen) closedThreadIds.add(dup.message.id);
  } else {
    try {
      await client.post(home, {
        text: card,
        labels: {
          state: "off",
          seat,
          machine,
          closed: "true",
          ...(runtimeLabel ? { runtime: runtimeLabel } : {}),
        },
      });
    } catch (err) {
      console.log(`board: check-out failed: ${errMsg(err)}`);
      return;
    }
  }

  const tfExists = existsSync(tf);
  const latestLocal = tfExists ? readThreadFile(tf) : {};
  const localMatchesClosed =
    latestLocal.launchId === expectLaunch &&
    Boolean(latestLocal.thread) &&
    closedThreadIds.has(latestLocal.thread);
  const canCleanLocal =
    !expectLaunch ||
    (otherOpenCount === 0 && closedThreadIds.size > 0 && (localMatchesClosed || !tfExists));
  if (canCleanLocal) {
    try {
      unlinkSync(tf);
    } catch {
      // already absent
    }
    try {
      unlinkSync(handoffMetaFile(project, seat));
    } catch {
      // already absent
    }
    if (!opts.keepHandoff) {
      archiveLocalHandoff(project, seat);
    }
  }
  console.log(`board: ${seat} checked out`);
}

async function cmdFetchHandoff(ctx) {
  const { project, seat, channel, opts, dry } = ctx;
  const fileSeat = seatFileSlug(seat);
  const localPath = join(HANDOFFS, project, `${fileSeat}.md`);
  const hmf = handoffMetaFile(project, seat);

  if (dry) {
    console.log(`would read ${channel} label=seat=${seat} limit=100`);
    if (opts.stdout) {
      console.log(`would download latest open ${fileSeat}.md to stdout`);
    } else if (opts.force) {
      console.log(`would force-download latest open ${fileSeat}.md into ${localPath} (atomic temp-file swap)`);
    } else {
      console.log(`would download latest open ${fileSeat}.md into ${localPath} (atomic temp-file swap)`);
    }
    return;
  }

  const b = await openBoard();
  if (!b) return;

  const diag = (msg) => logWarn(opts, msg);

  const lookup = await findOpenSeatThreads(b, channel, seat);
  if (!lookup.ok) {
    diag(`board: could not read ${channel}: ${errMsg(lookup.error)}`);
    return;
  }

  const { best, incomplete } = await findLatestHandoffForThreads(b, lookup.threads, seat);
  if (incomplete) {
    diag(`board: could not inspect all open threads for ${seat} on ${channel}; keeping local handoff`);
    return;
  }
  if (!best) {
    diag(`board: no open handoff for ${seat} on ${channel}`);
    return;
  }

  if (opts.stdout) {
    try {
      const res = await b.download(best.attId);
      if (!res || !res.ok) {
        const detail = res ? `HTTP ${res.status}` : "empty response";
        diag(`board: download failed: ${detail}`);
        return;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      process.stdout.write(buf);
    } catch (err) {
      diag(`board: download failed: ${errMsg(err)}`);
    }
    return;
  }

  let preDownloadSha = null;
  if (!opts.force && existsSync(localPath)) {
    const boardMs = Date.parse(best.when);
    const localMs = statSync(localPath).mtimeMs;
    const localSha = sha256Hex(readFileSync(localPath));
    preDownloadSha = localSha;
    const meta = readThreadFile(hmf);
    const metaAtt = typeof meta.attId === "string" ? meta.attId : null;
    const metaSha = typeof meta.sha256 === "string" ? meta.sha256 : null;

    // If we have a recorded sync baseline and the local file diverged from it, ALWAYS protect
    // the unuploaded local draft regardless of clock/mtime skew unless --force is passed.
    if (metaAtt && metaSha && localSha !== metaSha) {
      if (metaAtt === best.attId) {
        console.log(
          `board: local handoff has unuploaded edits (${localPath}); pass --force to replace with Board's ${best.attId}`,
        );
      } else {
        console.log(
          `board: local handoff has unuploaded edits and Board has newer ${best.attId} (${localPath}); use --stdout to compare or --force to replace`,
        );
      }
      return;
    }

    if (metaAtt && metaAtt === best.attId) {
      console.log(`board: the handoff here is the newest (${localPath})`);
      return;
    }

    // No known local edits: if local matches previous synced SHA, pull Board's newer attId
    // regardless of mtime; if no baseline exists yet, fall back to mtime comparison.
    const localUnmodifiedSinceSync = Boolean(metaAtt && metaSha && localSha === metaSha);
    if (!localUnmodifiedSinceSync && Number.isFinite(boardMs) && localMs >= boardMs) {
      console.log(`board: the handoff here is the newest (${localPath})`);
      return;
    }
  }

  // Atomic download: write to temp file first, ONLY rotate existing local file after download succeeds.
  mkdirSync(dirname(localPath), { recursive: true });
  const tmpPath = `${localPath}.tmp.${process.pid}`;
  let downloadedBuf;
  try {
    const res = await b.download(best.attId);
    if (!res || !res.ok) {
      const detail = res ? `HTTP ${res.status}` : "empty response";
      console.log(`board: download failed: ${detail}`);
      return;
    }
    downloadedBuf = Buffer.from(await res.arrayBuffer());
    writeFileSync(tmpPath, downloadedBuf);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    console.log(`board: download failed: ${errMsg(err)}`);
    return;
  }

  // Re-check for concurrent local edits during download before swapping.
  if (!opts.force && preDownloadSha !== null && existsSync(localPath)) {
    const currentSha = sha256Hex(readFileSync(localPath));
    if (currentSha !== preDownloadSha) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      console.log(
        `board: local handoff changed during download (${localPath}); keeping local copy (pass --force to replace)`,
      );
      return;
    }
  }

  if (existsSync(localPath)) {
    const prevPath = localPath.replace(/\.md$/, ".md.prev");
    renameSync(localPath, prevPath);
    console.log(`board: Board has a newer handoff; the copy here is kept as ${prevPath}`);
  }
  renameSync(tmpPath, localPath);
  writeThreadFile(hmf, {
    attId: best.attId,
    at: best.when || new Date().toISOString(),
    sha256: sha256Hex(downloadedBuf),
  });
  console.log(`board: fetched the handoff of ${best.when.slice(0, 16)} to ${localPath}`);
}

function formatInboxItem(item) {
  const ch = item?.first?.channel || "?";
  const last = item?.last || item?.first;
  const sender = last?.by?.profile || last?.by?.actor || "?";
  const rawText = String(last?.text || "").replace(/\s+/g, " ").trim();
  const snippet = rawText.length > 140 ? `${rawText.slice(0, 137)}...` : rawText;
  const unreadBadge =
    item?.unread > 0 || item?.unreadTask
      ? ` [unread:${item.unread || 0}${item.unreadTask ? `/${item.unreadTask}` : ""}]`
      : "";
  const reasons = Array.isArray(item?.reasons) && item.reasons.length ? ` (${item.reasons.join(",")})` : "";
  const itemId = item?.message ?? item?.thread;
  return `  ${itemId}${unreadBadge} #${ch}${reasons} ${sender}: ${snippet}`;
}

async function cmdInbox(ctx) {
  const { seat, opts, dry } = ctx;
  const profile = profileSlug(seat);

  if (opts.flagError) {
    logWarn(opts, `board: ${opts.flagError}`);
    if (opts.json) console.log(JSON.stringify({ error: "invalid_flag", message: opts.flagError }));
    return;
  }
  if (opts.wait && opts.unread) {
    logWarn(opts, "board: --wait and --unread cannot be combined; pass one or the other");
    if (opts.json) console.log(JSON.stringify({ error: "wait_and_unread_mutually_exclusive" }));
    return;
  }
  if (opts.wait && opts.markRead) {
    logWarn(opts, "board: --wait and --mark-read cannot be combined; pass one or the other");
    if (opts.json) console.log(JSON.stringify({ error: "wait_and_mark_read_mutually_exclusive" }));
    return;
  }
  if (opts.after && !opts.wait) {
    logWarn(opts, "board: --after only applies with --wait");
    if (opts.json) console.log(JSON.stringify({ error: "after_requires_wait" }));
    return;
  }
  const waitMs = opts.wait ? parseDurationMs(opts.wait) : null;
  if (opts.wait && !waitMs) {
    logWarn(opts, `board: invalid --wait duration "${opts.wait}" (use e.g. 30s, 5m, 30m, 1h)`);
    if (opts.json) console.log(JSON.stringify({ error: "invalid_wait_duration" }));
    return;
  }

  if (dry) {
    if (opts.markRead) {
      console.log(`would mark inbox item ${opts.markRead} read --as ${profile}`);
    } else if (opts.wait) {
      const afterNote = opts.after ? ` --after ${opts.after}` : "";
      console.log(`would wait ${opts.wait} on inbox --as ${profile}${afterNote}`);
    } else {
      console.log(`would read ${opts.unread ? "unread " : ""}inbox --as ${profile} --limit ${opts.limit}`);
    }
    return;
  }

  const b = await openBoard();
  if (!b) return;
  const client = b.as(profile);

  if (opts.markRead) {
    try {
      const item = await client.inbox.mark(opts.markRead);
      if (opts.json) {
        console.log(JSON.stringify({ marked: true, item }, null, 2));
      } else {
        console.log(`board: marked ${opts.markRead} read for ${seat}`);
      }
    } catch (err) {
      if (opts.json) {
        console.log(JSON.stringify({ marked: false, error: errMsg(err) }, null, 2));
      } else {
        console.log(`board: could not mark ${opts.markRead} read: ${errMsg(err)}`);
      }
    }
    return;
  }

  if (opts.wait) {
    const controller = new AbortController();
    let aborted = false;
    const onSig = () => {
      aborted = true;
      controller.abort();
    };
    process.once("SIGINT", onSig);
    process.once("SIGTERM", onSig);
    let after = opts.after || undefined;
    let event = null;
    const deadline = Date.now() + waitMs;
    try {
      if (!after) {
        const init = await client.inbox.poll({ wait: 0 }, controller.signal);
        after = init?.cursor;
      }
      while (!controller.signal.aborted) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        const next = await client.inbox.wait({ after }, { timeout: left, signal: controller.signal });
        if (!next) break;
        after = next.cursor || after;
        if (next.type === "inbox.item" && (next.change === "arrived" || next.change === "woke")) {
          event = next;
          break;
        }
      }
    } catch (err) {
      if (!aborted) {
        if (opts.json) {
          console.log(JSON.stringify({ event: null, cursor: after || null, error: errMsg(err) }, null, 2));
        } else {
          console.log(`board: inbox wait failed: ${errMsg(err)}`);
        }
        return;
      }
    } finally {
      process.off("SIGINT", onSig);
      process.off("SIGTERM", onSig);
    }

    if (opts.json) {
      console.log(
        JSON.stringify(
          { event, cursor: after || null, timeout: !event && !aborted, ...(aborted ? { aborted: true } : {}) },
          null,
          2,
        ),
      );
      return;
    }
    if (aborted && !event) {
      console.log(`board: inbox wait interrupted for ${seat}${after ? ` (cursor: ${after})` : ""}`);
      return;
    }
    if (!event) {
      console.log(`board: no new inbox items for ${seat} within ${opts.wait}${after ? ` (cursor: ${after})` : ""}`);
      return;
    }
    console.log(`board: new inbox item for ${seat}:`);
    console.log(formatInboxItem(event.item));
    if (event.cursor) {
      console.log(`  cursor: ${event.cursor}`);
    }
    return;
  }

  try {
    let before;
    let page = null;
    const collected = [];
    for (let hop = 0; hop < 5; hop++) {
      page = await client.inbox.items({
        ...(opts.unread ? { unread: true } : {}),
        ...(before ? { before } : {}),
        limit: opts.limit,
      });
      const batch = Array.isArray(page?.items) ? page.items : [];
      collected.push(...batch);
      if (collected.length >= opts.limit || !opts.unread || !page?.older || batch.length > 0) break;
      before = page.older;
    }
    const items = collected.slice(0, opts.limit);
    const outPage = { ...(page || {}), items };
    if (opts.json) {
      console.log(JSON.stringify(outPage, null, 2));
      return;
    }
    if (!items.length) {
      const moreNote = page?.older ? " (more older pages exist)" : "";
      console.log(
        `board: no ${opts.unread ? "unread " : ""}inbox items for ${seat}${page?.cursor ? ` (cursor: ${page.cursor})` : ""}${moreNote}`,
      );
      return;
    }
    for (const item of items) {
      console.log(formatInboxItem(item));
    }
    if (page?.cursor) {
      console.log(`  cursor: ${page.cursor}`);
    }
  } catch (err) {
    if (opts.json) {
      console.log(JSON.stringify({ items: [], error: errMsg(err) }, null, 2));
    } else {
      console.log(`board: could not read inbox for ${seat}: ${errMsg(err)}`);
    }
  }
}

async function cmdRead(ctx) {
  const { channel, opts, dry } = ctx;
  const labelPairs = Object.entries(opts.labels);
  if (dry) {
    const lbl = labelPairs.length ? ` labels=${labelPairs.map(([k, v]) => `${k}=${v}`).join(",")}` : "";
    console.log(`would read ${channel}${lbl} --limit ${opts.limit}`);
    return;
  }
  const b = await openBoard();
  if (!b) return;
  try {
    const fetchLimit = labelPairs.length ? Math.min(100, Math.max(opts.limit * 4, 40)) : opts.limit;
    const res = await b.threads({
      channel,
      ...(labelPairs.length ? { label: opts.labels } : {}),
      limit: fetchLimit,
    });
    const rawList = Array.isArray(res?.threads) ? res.threads : [];
    // Post-filter root labels so local SQLite backends (which match reply labels too)
    // behave identically to hosted Board when legacy replies carry stale state/seat labels.
    let list = labelPairs.length
      ? rawList.filter((t) => rootMatchesLabels(t, opts.labels))
      : rawList;

    // If root-label post-filtering dropped reply-only matches and older threads exist
    // (or the filtered page saturated at fetchLimit), scan unfiltered channel pages with `before`
    // so requested newest matches aren't starved.
    if (labelPairs.length && list.length < opts.limit && (res?.older || rawList.length >= fetchLimit)) {
      const { matched: scanned } = await scanChannelUnfiltered(
        b,
        channel,
        (t) => rootMatchesLabels(t, opts.labels),
        { maxPages: 20, maxMatches: opts.limit },
      );
      const byId = new Map();
      for (const t of [...scanned, ...list]) {
        const id = t?.message?.id;
        if (id && !byId.has(id)) byId.set(id, t);
      }
      list = [...byId.values()].sort((a, bThread) => {
        const ta = a?.message?.createdAt || "";
        const tb = bThread?.message?.createdAt || "";
        if (ta === tb) return String(a.message.id).localeCompare(String(bThread.message.id));
        return isNewerTs(ta, tb) ? 1 : -1;
      });
    }

    // Board returns threads oldest-first (newest last); keep the newest `opts.limit` matches.
    if (list.length > opts.limit) {
      list = list.slice(-opts.limit);
    }

    if (opts.json) {
      console.log(JSON.stringify({ ...res, threads: list }, null, 2));
      return;
    }
    if (!list.length) {
      console.log(`board: no threads on ${channel}`);
      return;
    }
    for (const t of list) {
      const line = formatThreadSummary(t);
      if (line) console.log(line);
    }
  } catch (err) {
    console.log(`board: could not read ${channel}: ${errMsg(err)}`);
  }
}

async function cmdSweep(ctx) {
  const { channel, opts, dry } = ctx;
  const fail = (msg) => {
    if (opts.json) {
      console.log(JSON.stringify({ channel, error: msg }, null, 2));
    } else {
      console.log(`board: ${msg}`);
    }
  };

  if (opts.flagError) {
    fail(opts.flagError);
    return;
  }

  const olderThanRaw = opts.olderThan ?? DEFAULT_SWEEP_OLDER_THAN;
  const olderThanMs = parseAgeDurationMs(olderThanRaw);
  if (olderThanMs === null) {
    fail(`invalid --older-than "${olderThanRaw}" (use e.g. 48h, 7d, 30m; max 365d)`);
    return;
  }

  let doneOlderThanRaw = opts.doneOlderThan ?? DEFAULT_SWEEP_DONE_OLDER_THAN;
  let doneOlderThanMs = parseAgeDurationMs(doneOlderThanRaw);
  if (doneOlderThanMs === null) {
    fail(`invalid --done-older-than "${doneOlderThanRaw}" (use e.g. 24h, 12h, 2d; max 365d)`);
    return;
  }
  if (opts.doneOlderThan === null && doneOlderThanMs > olderThanMs) {
    doneOlderThanMs = olderThanMs;
    doneOlderThanRaw = olderThanRaw;
  }

  if (dry) {
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            channel,
            mode: "dry-run",
            applyRequested: Boolean(opts.apply),
            olderThan: olderThanRaw,
            doneOlderThan: doneOlderThanRaw,
            includeCos: Boolean(opts.includeCos),
          },
          null,
          2,
        ),
      );
    } else {
      const modeNote = opts.apply ? "preview (--dry-run overrides --apply)" : "preview";
      console.log(
        `would sweep ${channel} (${modeNote}; older-than=${olderThanRaw}, done-older-than=${doneOlderThanRaw}, include-cos=${Boolean(opts.includeCos)})`,
      );
    }
    return;
  }

  const b = await openBoard(opts);
  if (!b) {
    if (opts.json) {
      fail("@vercel/board SDK is not installed (run ./install.sh to install ~/.claude/lib/board)");
    }
    return;
  }

  try {
    const me = await b.me();
    if (!me?.principal) {
      fail(`could not determine Board principal for ${channel}; refusing to sweep`);
      return;
    }

    const { matched, truncated } = await scanChannelUnfiltered(
      b,
      channel,
      (t) => isOpenSeatThread(t),
      { maxPages: 20 },
    );

    const ownedThreads = [];
    const skippedForeign = [];
    for (const t of matched) {
      const root = t?.message;
      if (isOwnedSeatThread(root, me)) {
        ownedThreads.push(t);
      } else {
        const labels = root?.labels || {};
        skippedForeign.push({
          id: root?.id || "",
          seat: String(labels.seat || "").trim(),
          state: String(labels.state || "working").trim().toLowerCase(),
          principal: root?.by?.principal || null,
          profile: root?.by?.profile || null,
        });
      }
    }

    const nowMs = Date.now();
    const initial = evaluateSweepCandidates(ownedThreads, {
      olderThanMs,
      doneOlderThanMs,
      includeCos: Boolean(opts.includeCos),
      nowMs,
    });
    const rootById = new Map(ownedThreads.map((t) => [t.message.id, t.message]));
    const kept = [...initial.kept];
    const skippedUnknownAge = [...initial.skippedUnknownAge];
    const skippedUnverified = [];

    // Fetch a single channel-wide recent event window only when at least one candidate
    // or protected-CoS thread has unedited root changes (version !== revision, or missing metadata).
    const needsEvents = [...initial.candidates, ...initial.protectedCos].some((e) =>
      hasUneditedRootChanges(rootById.get(e.id)),
    );
    const eventWindow = needsEvents ? await fetchChannelEventWindow(b, channel) : null;

    const refineWithLabelEvents = (entries) => {
      const remaining = [];
      for (const entry of entries) {
        const root = rootById.get(entry.id);
        const verdict = verifyLifecycleFreshness(entry, root, eventWindow, nowMs);
        if (verdict.status === "unverified") {
          skippedUnverified.push({ ...entry, unverifiedReason: verdict.reason });
          continue;
        }
        const ageMs = nowMs - verdict.activityMs;
        const updated =
          verdict.activityMs > entry.activityMs
            ? {
                ...entry,
                activityMs: verdict.activityMs,
                activityAt: new Date(verdict.activityMs).toISOString(),
                ageMs,
                age: formatAgeCompact(ageMs),
              }
            : entry;
        if (verdict.status === "active") {
          kept.push(updated);
          continue;
        }
        remaining.push(updated);
      }
      return remaining;
    };

    const candidates = refineWithLabelEvents(initial.candidates);
    const protectedCos = refineWithLabelEvents(initial.protectedCos);

    if (!opts.apply) {
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              channel,
              mode: "preview",
              olderThan: olderThanRaw,
              doneOlderThan: doneOlderThanRaw,
              includeCos: Boolean(opts.includeCos),
              truncated,
              scannedOpen: matched.length,
              candidates,
              protectedCos,
              keptCount: kept.length,
              skippedForeign,
              skippedUnverified,
              skippedUnknownAge,
            },
            null,
            2,
          ),
        );
        return;
      }

      if (!candidates.length) {
        const extra = [];
        if (protectedCos.length) {
          extra.push(`${protectedCos.length} protected CoS (${protectedCos.map((c) => c.seat).join(", ")})`);
        }
        if (skippedUnverified.length) {
          extra.push(`${skippedUnverified.length} unverified skipped`);
        }
        if (skippedForeign.length) {
          extra.push(`${skippedForeign.length} foreign/unowned skipped`);
        }
        if (truncated) extra.push("scan stopped at 20-page limit");
        const suffix = extra.length ? `; ${extra.join("; ")}` : "";
        console.log(
          `board: sweep ${channel} (preview) — 0 inactive seat threads to close (${kept.length} active${suffix})`,
        );
        return;
      }

      console.log(
        `board: sweep ${channel} (preview; older-than=${olderThanRaw}, done-older-than=${doneOlderThanRaw}) — ${candidates.length} candidate(s), ${kept.length} active:`,
      );
      for (const c of candidates) {
        const where = c.machine ? `, ${c.machine}` : "";
        console.log(`  [preview] ${c.seat} (${c.state}, idle ${c.age}${where}) · ${c.id}`);
      }
      if (protectedCos.length) {
        console.log(
          `  protected CoS (pass --include-cos to include): ${protectedCos.map((c) => `${c.seat} (${c.state}, idle ${c.age})`).join(", ")}`,
        );
      }
      if (skippedUnverified.length) {
        console.log(
          `  skipped unverified (${skippedUnverified.length}): ${skippedUnverified.map((c) => `${c.seat} (${c.unverifiedReason})`).join(", ")}`,
        );
      }
      if (skippedForeign.length) {
        console.log(
          `  skipped foreign/unowned (${skippedForeign.length}): ${skippedForeign.map((c) => c.seat).join(", ")}`,
        );
      }
      if (truncated) {
        console.log(
          "  note: channel scan stopped at the 20-page limit; older threads beyond the scanned window were not inspected.",
        );
      }
      console.log(`Run again with --apply to close ${candidates.length} inactive seat thread(s).`);
      return;
    }

    const actorName = opts.seat ? profileSlug(opts.seat) : "ops";
    const actorClient = b.as(actorName);
    const closed = [];
    const skippedDrifted = [];
    const failed = [];
    let currentEventWindow = eventWindow;

    for (const c of candidates) {
      try {
        // Re-read the current thread immediately before mutating so concurrent check-ins,
        // replies, or label-only reopens are never overwritten.
        const fresh = await b.thread(c.id, { limit: 1 });
        const freshRoot = fresh?.message;
        const freshLast =
          Array.isArray(fresh?.replies) && fresh.replies.length
            ? fresh.replies[fresh.replies.length - 1]
            : null;
        const freshThread = { message: freshRoot, last: freshLast };
        if (!isOpenSeatThread(freshThread) || !isOwnedSeatThread(freshRoot, me)) {
          skippedDrifted.push({ ...c, driftReason: "changed_or_closed" });
          continue;
        }
        const freshSeat = String(freshRoot.labels?.seat || "").trim();
        const freshState = String(freshRoot.labels?.state || "working").trim().toLowerCase();
        if (!opts.includeCos && isCosSeatName(freshSeat)) {
          skippedDrifted.push({ ...c, driftReason: "protected_cos" });
          continue;
        }
        const freshThresholdMs = freshState === "done" ? doneOlderThanMs : olderThanMs;
        const baseActivityMs = resolveThreadActivityMs(freshThread);
        const freshNowMs = Date.now();
        if (baseActivityMs <= 0 || freshNowMs - baseActivityMs <= freshThresholdMs) {
          skippedDrifted.push({ ...c, driftReason: "became_active" });
          continue;
        }
        const scannedRoot = rootById.get(c.id);
        if (
          hasUneditedRootChanges(freshRoot) &&
          (!currentEventWindow || freshRoot.version !== scannedRoot?.version)
        ) {
          currentEventWindow = await fetchChannelEventWindow(b, channel);
        }
        const freshVerdict = verifyLifecycleFreshness(
          { ...c, activityMs: baseActivityMs, thresholdMs: freshThresholdMs },
          freshRoot,
          currentEventWindow,
          freshNowMs,
        );
        if (freshVerdict.status === "unverified") {
          skippedDrifted.push({ ...c, driftReason: freshVerdict.reason });
          continue;
        }
        if (freshVerdict.status === "active") {
          skippedDrifted.push({ ...c, driftReason: "became_active" });
          continue;
        }
        const freshActivityMs = freshVerdict.activityMs;
        const freshAgeMs = freshNowMs - freshActivityMs;

        const freshLabels = freshRoot.labels || {};
        const precondition = {
          seat: freshLabels.seat ?? null,
          state: freshLabels.state ?? null,
          closed: freshLabels.closed ?? null,
        };
        try {
          await b.label(c.id, { if: precondition, set: { state: "off", closed: "true" } });
        } catch (lErr) {
          const code = lErr?.code || "";
          const status = lErr?.status;
          if (status === 409 || code === "label_conflict" || /label_conflict|409/i.test(errMsg(lErr))) {
            skippedDrifted.push({ ...c, driftReason: "label_conflict" });
            continue;
          }
          throw lErr;
        }

        const appliedEntry = {
          ...c,
          seat: freshSeat,
          state: freshState,
          activityMs: freshActivityMs,
          activityAt: new Date(freshActivityMs).toISOString(),
          ageMs: freshAgeMs,
          age: formatAgeCompact(freshAgeMs),
        };
        let replyWarning = null;
        try {
          await actorClient.reply(c.id, {
            text: `[${actorName}] swept inactive seat ${appliedEntry.seat} (${appliedEntry.state}, idle ${appliedEntry.age}) · marked state=off, closed=true`,
          });
        } catch (rErr) {
          replyWarning = errMsg(rErr);
        }
        closed.push(replyWarning ? { ...appliedEntry, replyWarning } : appliedEntry);
      } catch (err) {
        failed.push({ ...c, error: errMsg(err) });
      }
    }

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            channel,
            mode: "apply",
            olderThan: olderThanRaw,
            doneOlderThan: doneOlderThanRaw,
            includeCos: Boolean(opts.includeCos),
            truncated,
            scannedOpen: matched.length,
            closed,
            skippedDrifted,
            skippedUnverified,
            failed,
            protectedCos,
            keptCount: kept.length,
            skippedForeign,
            skippedUnknownAge,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (!closed.length && !failed.length) {
      const extra = [];
      if (protectedCos.length) {
        extra.push(`${protectedCos.length} protected CoS (${protectedCos.map((c) => c.seat).join(", ")})`);
      }
      if (skippedDrifted.length) {
        extra.push(`${skippedDrifted.length} skipped after drift`);
      }
      if (skippedUnverified.length) {
        extra.push(`${skippedUnverified.length} unverified skipped`);
      }
      if (skippedForeign.length) {
        extra.push(`${skippedForeign.length} foreign/unowned skipped`);
      }
      if (truncated) {
        extra.push("scan stopped at 20-page limit; older threads beyond the scanned window were not inspected");
      }
      const suffix = extra.length ? `; ${extra.join("; ")}` : "";
      console.log(`board: sweep ${channel} — nothing to close (${kept.length} active${suffix})`);
      return;
    }

    console.log(
      `board: sweep ${channel} — closed ${closed.length} thread(s)${skippedDrifted.length ? `, ${skippedDrifted.length} skipped after drift` : ""}${skippedUnverified.length ? `, ${skippedUnverified.length} unverified skipped` : ""}${failed.length ? `, ${failed.length} failed` : ""} (${kept.length} active remaining):`,
    );
    for (const c of closed) {
      const warn = c.replyWarning ? ` (audit reply failed: ${c.replyWarning})` : "";
      console.log(`  [closed] ${c.seat} (${c.state}, idle ${c.age}) · ${c.id}${warn}`);
    }
    for (const s of skippedDrifted) {
      console.log(`  [skipped] ${s.seat} · ${s.id} (${s.driftReason})`);
    }
    for (const u of skippedUnverified) {
      console.log(`  [unverified] ${u.seat} · ${u.id} (${u.unverifiedReason})`);
    }
    for (const f of failed) {
      console.log(`  [failed] ${f.seat} · ${f.id}: ${f.error}`);
    }
    if (protectedCos.length) {
      console.log(
        `  protected CoS (pass --include-cos to include): ${protectedCos.map((c) => `${c.seat} (${c.state}, idle ${c.age})`).join(", ")}`,
      );
    }
    if (skippedForeign.length) {
      console.log(
        `  skipped foreign/unowned (${skippedForeign.length}): ${skippedForeign.map((c) => c.seat).join(", ")}`,
      );
    }
    if (truncated) {
      console.log(
        "  note: channel scan stopped at the 20-page limit; older threads beyond the scanned window were not inspected.",
      );
    }
  } catch (err) {
    fail(`could not sweep ${channel}: ${errMsg(err)}`);
  }
}

async function findMachineThreads(b, channel, machineFilter = null) {
  const wanted = machineFilter ? { kind: "machine", machine: machineFilter } : { kind: "machine" };
  const res = await b.threads({ channel, label: wanted, limit: 100 });
  const raw = Array.isArray(res?.threads) ? res.threads : [];
  let matches = raw.filter((t) => rootMatchesLabels(t, wanted));
  let truncated = false;
  if (res?.older || raw.length >= 100) {
    const scan = await scanChannelUnfiltered(
      b,
      channel,
      (t) => rootMatchesLabels(t, wanted),
      { maxPages: 20 },
    );
    truncated = scan.truncated;
    const byId = new Map();
    for (const t of [...scan.matched, ...matches]) {
      const id = t?.message?.id;
      if (id && !byId.has(id)) byId.set(id, t);
    }
    matches = [...byId.values()];
  }
  matches.sort((a, bThread) => {
    const ta = a?.message?.createdAt || "";
    const tb = bThread?.message?.createdAt || "";
    if (ta === tb) return String(a?.message?.id || "").localeCompare(String(bThread?.message?.id || ""));
    return isNewerTs(ta, tb) ? 1 : -1;
  });
  return { matches, truncated };
}

function logWarn(opts, msg) {
  if (opts?.json || opts?.stdout) console.error(msg);
  else console.log(msg);
}

async function cmdRegisterMachine(ctx) {
  const { channel, opts, dry } = ctx;
  let record;
  let labels;
  let text;
  try {
    record = collectMachineRecord({
      machine: opts.machine,
      tier: opts.tier,
      roots: opts.roots,
      caps: opts.caps,
    });
    labels = buildMachineLabels(record);
    text = formatMachineCard(record);
  } catch (err) {
    const detail = errMsg(err);
    if (opts.json) {
      console.log(JSON.stringify({ action: "error", channel, error: detail }, null, 2));
    } else {
      console.log(`board: register-machine refused: ${detail}`);
    }
    return;
  }

  const profile = profileSlug(`machine/${record.machine}`);

  if (dry) {
    if (opts.json) {
      console.log(JSON.stringify({ channel, profile, labels, record }, null, 2));
      return;
    }
    const labelStr = Object.entries(labels)
      .map(([k, v]) => `${k}=${v}`)
      .join(",");
    console.log(`would upsert machine card in ${channel} --as ${profile} labels=${labelStr}`);
    console.log(text);
    return;
  }

  if (!process.env.BOARD_URL?.trim() && !process.env.BOARD_SCOPE?.trim()) {
    const msg =
      "register-machine requires BOARD_URL or BOARD_SCOPE so scheduled runs never publish machine inventory to an unintended board";
    if (opts.json) {
      console.log(JSON.stringify({ action: "error", channel, error: msg }, null, 2));
    } else {
      console.log(`board: ${msg}`);
    }
    return;
  }

  const b = await openBoard();
  if (!b) return;
  const client = b.as(profile);
  const isOwnedCard = (t, me) => {
    const m = t?.message;
    if (m?.labels?.machine !== record.machine) return false;
    // Verify author principal, actor, and profile via SDK `message.by` against `client.me()`.
    // Reject cards missing `by` or authored by another principal/profile so foreign cards
    // never block this host's heartbeat and are never edited or relabeled.
    const by = m?.by;
    if (!by || typeof by !== "object") return false;
    if (by.profile !== profile) return false;
    if (!me?.principal || !me?.actor) return false;
    if (by.principal !== me.principal || by.actor !== me.actor) return false;
    const parsedCard = parseMachineCard(m?.text);
    if (parsedCard && parsedCard.machine !== record.machine) return false;
    return true;
  };
  const updateOwnedCards = async (owned) => {
    const primary = owned[owned.length - 1];
    const primaryId = primary.message.id;
    const { set, unset } = diffManagedMachineLabels(primary.message.labels, labels);
    // Sequence edit BEFORE label so a failed edit never leaves stale card text with mutated labels.
    const editOpts =
      typeof primary.message.revision === "number" ? { revision: primary.message.revision } : undefined;
    await (editOpts ? client.edit(primaryId, text, editOpts) : client.edit(primaryId, text));
    await client.label(primaryId, unset.length ? { set, unset } : { set });

    let archivedDuplicates = 0;
    const archiveErrors = [];
    if (owned.length > 1) {
      const settled = await Promise.allSettled(
        owned.slice(0, -1).map((dup) =>
          client.label(dup.message.id, {
            set: { kind: "machine_archived", status: "superseded" },
          }),
        ),
      );
      for (const r of settled) {
        if (r.status === "fulfilled") archivedDuplicates += 1;
        else archiveErrors.push(errMsg(r.reason));
      }
      if (archiveErrors.length) {
        logWarn(opts, `board: could not archive ${archiveErrors.length} duplicate card(s): ${archiveErrors[0]}`);
      }
    }
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            action: "updated",
            channel,
            id: primaryId,
            archived_duplicates: archivedDuplicates,
            ...(archiveErrors.length ? { archive_errors: archiveErrors } : {}),
            record,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `board: updated machine ${record.machine} on ${channel} (${record.repos.length} repos, id=${primaryId})`,
      );
    }
  };

  try {
    const me = await client.me();
    const { matches: existing, truncated } = await findMachineThreads(b, channel, record.machine);
    const owned = existing.filter((t) => isOwnedCard(t, me));

    if (owned.length) {
      await updateOwnedCards(owned);
      return;
    }

    // Refuse to create a new card whenever the scan was truncated and no owned card was found
    // (even if unowned/foreign matches were present), since this host's card may lie past the scan cap.
    if (truncated) {
      const msg = `channel ${channel} scan was truncated; refusing to create a potentially duplicate card for ${record.machine}`;
      if (opts.json) {
        console.log(JSON.stringify({ action: "aborted", channel, error: msg }, null, 2));
      } else {
        console.log(`board: ${msg}`);
      }
      return;
    }

    const postId = `reg-${record.machine}`;
    let msg;
    try {
      msg = await client.post(channel, { id: postId, text, labels, noSync: true });
    } catch (postErr) {
      const isDupId =
        postErr?.code === "duplicate_id" ||
        (postErr?.status === 409 && /duplicate_id/i.test(String(postErr?.message || "")));
      if (!isDupId) throw postErr;
      // Concurrent initial registration race (or prior card archived/deleted): re-read before acting.
      const rescan = await findMachineThreads(b, channel, record.machine);
      const rescanOwned = rescan.matches.filter((t) => isOwnedCard(t, me));
      if (rescanOwned.length) {
        await updateOwnedCards(rescanOwned);
        return;
      }
      if (rescan.truncated) {
        const msgText = `channel ${channel} scan was truncated after duplicate_id; refusing to create a duplicate card for ${record.machine}`;
        if (opts.json) {
          console.log(JSON.stringify({ action: "aborted", channel, error: msgText }, null, 2));
        } else {
          console.log(`board: ${msgText}`);
        }
        return;
      }
      // Prior card with `reg-<machine>` was archived or deleted; re-register with a minute-bucketed idempotency key.
      const fallbackId = `reg-${record.machine}-${Math.floor(Date.now() / 60000)}`;
      msg = await client.post(channel, { id: fallbackId, text, labels, noSync: true });
    }
    if (opts.json) {
      console.log(JSON.stringify({ action: "registered", channel, id: msg.id, record }, null, 2));
    } else {
      console.log(
        `board: registered machine ${record.machine} on ${channel} (${record.repos.length} repos, id=${msg.id})`,
      );
    }
  } catch (err) {
    const detail = errMsg(err);
    if (opts.json) {
      console.log(JSON.stringify({ action: "error", channel, error: detail }, null, 2));
    } else {
      console.log(`board: could not register machine ${record.machine} on ${channel}: ${detail}`);
    }
  }
}

async function cmdMachines(ctx) {
  const { channel, opts, dry } = ctx;
  const filters = {
    repo: opts.repo,
    caps: opts.caps,
    os: opts.os,
    cli: opts.cli,
  };
  if (dry) {
    const parts = [];
    if (filters.repo) parts.push(`--repo ${filters.repo}`);
    for (const c of filters.caps) parts.push(`--cap ${c}`);
    if (filters.os) parts.push(`--os ${filters.os}`);
    if (filters.cli) parts.push(`--cli ${filters.cli}`);
    console.log(`would read machines from ${channel}${parts.length ? ` ${parts.join(" ")}` : ""}`);
    return;
  }

  const b = await openBoard();
  if (!b) return;
  try {
    const { matches: threads, truncated } = await findMachineThreads(b, channel);
    if (truncated) {
      logWarn(opts, `board: warning — channel ${channel} scan was truncated; fleet list may be incomplete`);
    }
    const byMachine = new Map();
    let skipped = 0;
    for (const t of threads) {
      const rec = parseMachineCard(t?.message?.text);
      const labelMachine = t?.message?.labels?.machine;
      if (!rec?.machine || (labelMachine && rec.machine !== labelMachine)) {
        skipped += 1;
        continue;
      }
      const prev = byMachine.get(rec.machine);
      if (!prev || isNewerTs(rec.updated_at, prev.record.updated_at)) {
        byMachine.set(rec.machine, { id: t.message.id, record: rec });
      }
    }
    if (skipped > 0) {
      logWarn(opts, `board: skipped ${skipped} malformed machine card(s) on ${channel}`);
    }

    const all = [...byMachine.values()]
      .map(({ id, record }) => ({
        ...record,
        id,
        freshness: computeFreshness(record.updated_at),
      }))
      .sort((a, bRec) => a.machine.localeCompare(bRec.machine));

    const filtered = filterMachineRecords(all, filters);
    if (opts.json) {
      console.log(JSON.stringify({ channel, truncated, machines: filtered }, null, 2));
      return;
    }
    if (!filtered.length) {
      console.log(`board: no matching machines on ${channel}`);
      return;
    }
    for (const m of filtered) {
      const age =
        m.freshness.ageMinutes === null
          ? "unknown"
          : m.freshness.ageMinutes < 60
            ? `${m.freshness.ageMinutes}m ago`
            : `${Math.round(m.freshness.ageMinutes / 60)}h ago`;
      const caps = m.capabilities?.length ? ` caps=[${m.capabilities.join(",")}]` : "";
      const clis = Object.keys(m.clis || {}).join(",");
      let repoNote = `${m.repos.length} repos`;
      if (opts.repo) {
        const q = opts.repo.trim().toLowerCase().replace(/\.git$/, "");
        const hit = m.repos.find((r) => {
          const full = r.repo.toLowerCase();
          return full === q || full.split("/").pop() === q;
        });
        if (hit) {
          const where = hit.path ? ` @ ${hit.path}` : "";
          repoNote = `${hit.repo}${where}${hit.branch ? ` [${hit.branch}]` : ""}`;
        }
      }
      console.log(
        `${m.machine} (${m.freshness.state}, ${age}) ${m.os}/${m.arch} ${m.tier} · ${repoNote} · clis=[${clis}]${caps}`,
      );
    }
  } catch (err) {
    const detail = errMsg(err);
    if (opts.json) {
      console.log(JSON.stringify({ channel, error: detail, machines: [] }, null, 2));
    } else {
      console.log(`board: could not read machines on ${channel}: ${detail}`);
    }
  }
}

export async function main(rawArgv = process.argv.slice(2)) {
  const { args, opts } = parseArgs(rawArgv);
  const sub = args[0];
  if (
    !sub ||
    ![
      "checkin",
      "status",
      "checkout",
      "fetch-handoff",
      "inbox",
      "read",
      "sweep",
      "register-machine",
      "machines",
    ].includes(sub)
  ) {
    console.log(USAGE);
    return;
  }

  if (sub === "sweep") {
    const sweepOpts = parseSweepArgs(rawArgv);
    const sweepProject = sweepOpts.project || projectNameFromCwd(process.cwd());
    const sweepChannel =
      normalizeChannel(sweepOpts.channel) || `${channelSlug(sweepProject)}/status`;
    if (
      !sweepOpts.flagError &&
      !process.env.BOARD_URL?.trim() &&
      !process.env.BOARD_SCOPE?.trim() &&
      !sweepOpts.dry
    ) {
      logWarn(
        sweepOpts,
        "board: neither BOARD_URL nor BOARD_SCOPE is set; if the login has several teams, the post may be refused.",
      );
    }
    await cmdSweep({ channel: sweepChannel, opts: sweepOpts, dry: sweepOpts.dry });
    return;
  }

  const project = opts.project || projectNameFromCwd(process.cwd());
  const explicit = normalizeChannel(opts.channel);
  const defaultChannel =
    sub === "register-machine" || sub === "machines"
      ? DEFAULT_FLEET_CHANNEL
      : `${channelSlug(project)}/status`;
  const channel = explicit || defaultChannel;

  if (
    sub !== "register-machine" &&
    !process.env.BOARD_URL?.trim() &&
    !process.env.BOARD_SCOPE?.trim() &&
    !opts.dry
  ) {
    logWarn(
      opts,
      "board: neither BOARD_URL nor BOARD_SCOPE is set; if the login has several teams, the post may be refused.",
    );
  }

  if (sub === "read") {
    await cmdRead({ channel, opts, dry: opts.dry });
    return;
  }
  if (sub === "register-machine") {
    await cmdRegisterMachine({ channel, opts, dry: opts.dry });
    return;
  }
  if (sub === "machines") {
    await cmdMachines({ channel, opts, dry: opts.dry });
    return;
  }

  const seat = opts.seat || process.env.AGENT_KIT_SEAT?.trim() || null;
  if (!seat) {
    const msg = "board: this session has no seat name, so it does not check in. Run /rename <seat> first.";
    logWarn(opts, msg);
    if (opts.json) console.log(JSON.stringify({ error: "missing_seat", message: msg }));
    return;
  }

  const role = opts.role || process.env.AGENT_KIT_ROLE?.trim() || "session";
  const runtime = normalizeRuntime(opts.runtime || process.env.AGENT_KIT_RUNTIME);
  const machine = machineName();
  const tf = threadFile(project, seat);
  const saved = readThreadFile(tf);
  const known = { role, machine, ...saved };
  const home = normalizeChannel(known.channel) || defaultChannel;
  const elsewhere = Boolean(explicit) && explicit !== home;

  const ctx = {
    args,
    opts,
    project,
    seat,
    role,
    runtime,
    machine,
    channel,
    explicit,
    home,
    elsewhere,
    known,
    tf,
    dry: opts.dry,
  };

  if (sub === "checkin") await cmdCheckin(ctx);
  else if (sub === "fetch-handoff") await cmdFetchHandoff(ctx);
  else if (sub === "inbox") await cmdInbox(ctx);
  else if (sub === "status") await cmdStatus(ctx);
  else if (sub === "checkout") await cmdCheckout(ctx);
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

if (isMain) {
  main().catch((err) => {
    const detail = errMsg(err);
    if (process.argv.slice(2).includes("--json")) {
      console.log(JSON.stringify({ error: `unexpected error: ${detail}` }, null, 2));
    } else {
      console.log(`board: unexpected error: ${detail}`);
    }
    process.exit(0);
  });
}

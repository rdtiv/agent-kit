/**
 * Cross-platform machine & repository discovery for Vercel Board (`fleet/machines`).
 *
 * Pure Node.js ESM (macOS, Linux, Windows) with zero external dependencies so the
 * exact same command runs on MacBook Air, Mac Mini Pro, Linux boxes, and Windows
 * office machines.
 *
 * Data-minimization contract:
 * - Never reads `.env` files, credentials, or file-server contents.
 * - Rejects `file://` remotes and UNC/network roots (`\\server\share`, `//server/share`).
 * - Strips any URL userinfo/query/fragment from git remotes.
 * - Aliases non-home root paths (`root#1/...`) so host drive letters or corporate folder
 *   trees outside `$HOME` are never published raw to Board.
 * - Publishes only abstract Herdr peer labels (never SSH targets/IPs) and strictly parsed
 *   numeric CLI versions (or `"installed"`).
 * - Budgets every card strictly under `@vercel/board`'s 10,000-char text limit without
 *   ever truncating JSON.
 */

import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { arch as osArch, homedir, hostname, platform as osPlatform, totalmem } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";

export const MACHINE_SCHEMA = "agent-kit.machine.v1";
export const DEFAULT_FLEET_CHANNEL = "fleet/machines";
export const MAX_CARD_CHARS = 9500;
export const MAX_CAPABILITIES = 10;

const ALLOWED_REMOTE_PROTOCOLS = new Set(["https:", "http:", "ssh:", "git:"]);
const SEMVER_RE = /\b(\d+\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9.-]+)?)\b/;

const TRACKED_CLIS = [
  { name: "claude", args: ["--version"], labelKey: "cli_claude" },
  { name: "agy", args: ["--version"], labelKey: "cli_agy" },
  { name: "codex", args: ["--version"], labelKey: "cli_codex" },
  { name: "grok", args: ["--version"], labelKey: "cli_grok" },
  { name: "herdr", args: ["--version"], labelKey: "cli_herdr" },
  { name: "hc", args: ["--version"], labelKey: "cli_hc" },
  { name: "vercel", args: ["--version"], labelKey: null },
  { name: "gh", args: ["--version"], labelKey: null },
  { name: "git", args: ["--version"], labelKey: null },
  { name: "uv", args: ["--version"], labelKey: null },
  { name: "docker", args: ["--version"], labelKey: "cli_docker" },
  { name: "az", args: ["version", "--output", "tsv"], labelKey: "cli_az" },
  { name: "pwsh", args: ["--version"], labelKey: null },
];

const EXTRA_POSIX_BINS = ["/opt/homebrew/bin", "/usr/local/bin", ".local/bin", ".cargo/bin"];

export function sanitizeTag(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function cleanLine(raw, maxLen = 120) {
  return String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/```/g, "'''")
    .trim()
    .slice(0, maxLen);
}

export function normalizePlatform(p = osPlatform()) {
  if (p === "darwin") return "macos";
  if (p === "win32") return "windows";
  return p || "linux";
}

/**
 * Normalize a machine identifier.
 * - Automatic hostnames drop domain suffixes (`laptop-15.local` -> `laptop-15`).
 * - Explicit labels (`--machine` or `machine.json` `label`) keep every segment so
 *   `office.lab-east` and `office.lab-west` never collide, and fail closed if unsluggable.
 */
export function normalizeMachineId(explicitRaw, fallbackHostname = hostname()) {
  if (explicitRaw !== undefined && explicitRaw !== null && String(explicitRaw).trim() !== "") {
    const slug = sanitizeTag(explicitRaw);
    if (!slug) {
      throw new Error(`invalid machine label "${String(explicitRaw)}" (must contain ASCII letters or digits)`);
    }
    return slug;
  }
  const short = String(fallbackHostname || "local").split(".")[0];
  return sanitizeTag(short) || "local";
}

export function defaultMachineConfigPath(home = homedir()) {
  return join(home, ".config", "agent-kit", "machine.json");
}

export function isNetworkPath(rawPath) {
  const s = String(rawPath || "").trim();
  return s.startsWith("\\\\") || s.startsWith("//");
}

export function isAbsoluteOrTildePath(rawPath) {
  const s = String(rawPath || "").trim();
  if (!s) return false;
  if (s === "~" || s.startsWith("~/") || s.startsWith("~\\")) return true;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  return isAbsolute(s);
}

/**
 * Read and strictly validate `~/.config/agent-kit/machine.json`.
 * Strips a leading UTF-8 BOM. Fails closed (throws) when the file exists but is
 * unreadable, malformed JSON, or has invalid field types, so scheduled runs never
 * silently overwrite a machine card with empty defaults.
 */
export function readMachineConfig(configPath = defaultMachineConfigPath()) {
  if (!existsSync(configPath)) return {};
  let raw;
  try {
    raw = readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
  } catch (err) {
    throw new Error(`could not read ${configPath}: ${err.message || err}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`malformed JSON in ${configPath}: ${err.message || err}`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`invalid ${configPath}: top-level value must be a JSON object`);
  }
  if (data.label !== undefined && (typeof data.label !== "string" || !sanitizeTag(data.label))) {
    throw new Error(`invalid ${configPath}: "label" must be a non-empty alphanumeric string`);
  }
  if (data.tier !== undefined && (typeof data.tier !== "string" || !sanitizeTag(data.tier))) {
    throw new Error(`invalid ${configPath}: "tier" must be a non-empty string`);
  }
  if (data.roots !== undefined) {
    if (!Array.isArray(data.roots) || !data.roots.every((r) => typeof r === "string" && r.trim())) {
      throw new Error(`invalid ${configPath}: "roots" must be an array of non-empty path strings`);
    }
    for (const r of data.roots) {
      if (isNetworkPath(r)) {
        throw new Error(`invalid ${configPath}: network/UNC roots are not allowed in "roots"`);
      }
      if (!isAbsoluteOrTildePath(r)) {
        throw new Error(`invalid ${configPath}: every root must be absolute or start with "~/"`);
      }
    }
  }
  if (data.capabilities !== undefined) {
    if (!Array.isArray(data.capabilities) || !data.capabilities.every((c) => typeof c === "string")) {
      throw new Error(`invalid ${configPath}: "capabilities" must be an array of strings`);
    }
  }
  return data;
}

export function expandUserPath(p, home = homedir()) {
  const raw = String(p || "").trim();
  if (!raw) return "";
  if (isNetworkPath(raw)) {
    throw new Error("network/UNC paths are not allowed as repository roots");
  }
  if (raw === "~") return resolve(home);
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return resolve(join(home, raw.slice(2)));
  }
  return resolve(raw);
}

/**
 * Format a path safely for Board publication:
 * - Paths inside `$HOME` become `~/...` (POSIX forward slashes).
 * - Paths outside `$HOME` are aliased under the matching root alias (`root#1/...`)
 *   so raw host drive letters or corporate directory trees never leak to Board.
 */
export function formatSafePath(targetPath, home = homedir(), rootAliases = [], platform = osPlatform()) {
  const normP = resolve(targetPath);
  const normH = resolve(home);
  const cmpP = platform === "win32" ? normP.toLowerCase() : normP;
  const cmpH = platform === "win32" ? normH.toLowerCase() : normH;
  const relHome = relative(cmpH, cmpP);
  if (relHome === "") return "~";
  if (!relHome.startsWith("..") && !isAbsolute(relHome)) {
    // Preserve original casing from normP via slice length when possible.
    const actualRel = relative(normH, normP).replace(/\\/g, "/");
    return `~/${actualRel}`;
  }
  for (const { absRoot, alias } of rootAliases) {
    const cmpR = platform === "win32" ? absRoot.toLowerCase() : absRoot;
    const relR = relative(cmpR, cmpP);
    if (relR === "") return alias;
    if (!relR.startsWith("..") && !isAbsolute(relR)) {
      const actualRel = relative(absRoot, normP).replace(/\\/g, "/");
      return `${alias}/${actualRel}`;
    }
  }
  return `external/${basename(normP)}`;
}

/**
 * Parse a git remote URL into `{ host, repo }` (lowercased `owner/repo`),
 * strictly rejecting `file://` and stripping any embedded credentials/query/fragment.
 */
export function parseGitRemote(rawUrl) {
  const s = String(rawUrl || "").trim().replace(/^["']|["']$/g, "");
  if (!s) return null;

  // Reject Windows drive paths and UNC paths immediately.
  if (/^[a-zA-Z]:[\\/]/.test(s) || isNetworkPath(s)) return null;

  // SCP-style SSH: [user@]host:[/]owner/repo[.git][/]
  if (!s.includes("://")) {
    const scp = /^(?:[^@/\s]+@)?([a-zA-Z0-9.-]+):(\/?[^\s?#]+)$/.exec(s);
    if (!scp) return null;
    const host = scp[1].toLowerCase();
    const pathPart = scp[2]
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "");
    if (!pathPart || pathPart.includes("..")) return null;
    return { host, repo: pathPart.toLowerCase() };
  }

  // Standard URL: allow ONLY https:, http:, ssh:, git: (never file:!).
  try {
    const parsed = new URL(s);
    if (!ALLOWED_REMOTE_PROTOCOLS.has(parsed.protocol.toLowerCase())) return null;
    const host = (parsed.hostname || "").toLowerCase();
    const pathPart = parsed.pathname
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "");
    if (!host || !pathPart || pathPart.includes("..")) return null;
    return { host, repo: pathPart.toLowerCase() };
  } catch {
    return null;
  }
}

function parseOriginFromGitConfig(configText) {
  const lines = String(configText || "").split(/\r?\n/);
  let inOrigin = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    if (trimmed.startsWith("[")) {
      inOrigin = /^\[remote\s+"origin"\]$/i.test(trimmed);
      continue;
    }
    if (inOrigin) {
      const m = /^url\s*=\s*(.+)$/i.exec(trimmed);
      if (m) {
        return m[1].trim().replace(/^["']|["']$/g, "");
      }
    }
  }
  return null;
}

function readBranchFromHead(headPath) {
  try {
    const raw = readFileSync(headPath, "utf8").trim();
    if (raw.startsWith("ref:")) {
      const ref = raw.slice(4).trim();
      return cleanLine(ref.replace(/^refs\/heads\//, ""), 80);
    }
    return cleanLine(raw.slice(0, 8), 16) || null;
  } catch {
    return null;
  }
}

function inspectGitEntry(dirPath) {
  const dotGit = join(dirPath, ".git");
  let st;
  try {
    st = lstatSync(dotGit);
  } catch {
    return null;
  }

  let gitDir = dotGit;
  let commonDir = dotGit;
  let isWorktree = false;

  if (st.isFile()) {
    try {
      const raw = readFileSync(dotGit, "utf8").trim();
      const m = /^gitdir:\s*(.+)$/i.exec(raw);
      if (!m) return null;
      const target = m[1].trim();
      gitDir = isAbsolute(target) ? resolve(target) : resolve(dirPath, target);
      commonDir = gitDir;
      const commonFile = join(gitDir, "commondir");
      if (existsSync(commonFile)) {
        const rel = readFileSync(commonFile, "utf8").trim();
        if (rel) {
          commonDir = isAbsolute(rel) ? resolve(rel) : resolve(gitDir, rel);
          isWorktree = true;
        }
      }
    } catch {
      return null;
    }
  } else if (!st.isDirectory()) {
    return null;
  }

  let originRaw = null;
  try {
    const cfgPath = join(commonDir, "config");
    if (existsSync(cfgPath)) {
      originRaw = parseOriginFromGitConfig(readFileSync(cfgPath, "utf8"));
    }
  } catch {
    // ignore unreadable config
  }

  const parsed = originRaw ? parseGitRemote(originRaw) : null;
  const branch = readBranchFromHead(join(gitDir, "HEAD"));
  // For origin-less linked worktrees, derive local repo name from the primary repo dir
  // (`<primary>/.git` -> `basename(dirname(commonDir))`) so worktrees group with their primary.
  const primaryDirName =
    isWorktree && basename(commonDir) === ".git"
      ? basename(dirname(commonDir))
      : basename(dirPath);
  const canonical = parsed ? parsed.repo : `local/${sanitizeTag(primaryDirName) || "repo"}`;
  return {
    canonical,
    commonDir,
    host: parsed ? parsed.host : null,
    path: dirPath,
    branch,
    isWorktree,
  };
}

/**
 * Build safe aliases for roots outside `$HOME` so raw host paths are never published.
 */
export function buildRootAliases(roots, home = homedir(), platform = osPlatform()) {
  const aliases = [];
  let nonHomeIdx = 0;
  const normH = resolve(home);
  const cmpH = platform === "win32" ? normH.toLowerCase() : normH;
  for (const rawRoot of roots) {
    const absRoot = expandUserPath(rawRoot, home);
    if (!absRoot || !existsSync(absRoot)) continue;
    const cmpR = platform === "win32" ? absRoot.toLowerCase() : absRoot;
    const rel = relative(cmpH, cmpR);
    const inHome = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    if (!inHome) {
      nonHomeIdx += 1;
      aliases.push({ absRoot, alias: `root#${nonHomeIdx}` });
    }
  }
  return aliases;
}

/**
 * Scan one level inside each existing root directory for git repositories and linked worktrees.
 * Groups linked worktrees (including origin-less ones via `commonDir`) and duplicate clones
 * cleanly under one canonical `owner/repo`.
 */
export function scanRepos(roots, home = homedir(), platform = osPlatform()) {
  const byKey = new Map();
  const byCommonDir = new Map();
  const seenDirs = new Set();
  const rootAliases = buildRootAliases(roots, home, platform);
  const existingSafeRoots = [];

  for (const rawRoot of roots) {
    const root = expandUserPath(rawRoot, home);
    if (!root || !existsSync(root)) continue;
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    const safeRoot = formatSafePath(root, home, rootAliases, platform);
    if (!existingSafeRoots.includes(safeRoot)) existingSafeRoots.push(safeRoot);

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith(".") || ent.name === "node_modules") continue;
      const full = resolve(root, ent.name);
      if (seenDirs.has(full)) continue;
      seenDirs.add(full);

      const info = inspectGitEntry(full);
      if (!info) continue;

      const displayPath = formatSafePath(info.path, home, rootAliases, platform);
      const commonKey = platform === "win32" ? info.commonDir.toLowerCase() : info.commonDir;
      let group = byCommonDir.get(commonKey) || byKey.get(info.canonical);
      if (!group) {
        group = {
          repo: info.canonical,
          host: info.host,
          path: null,
          branch: null,
          paths: [],
          worktrees: 0,
        };
        byKey.set(info.canonical, group);
      }
      byCommonDir.set(commonKey, group);

      if (info.isWorktree) {
        group.worktrees += 1;
        if (!group.path) {
          group.path = displayPath;
          group.branch = info.branch;
        }
      } else {
        if (!group.path || !group.paths.length) {
          group.path = displayPath;
          group.branch = info.branch;
          if (info.host) group.host = info.host;
        } else if (info.host === "github.com" && group.host !== "github.com") {
          group.host = info.host;
        }
        group.paths.push(displayPath);
      }
    }
  }

  const repos = [...byKey.values()]
    .map((g) => {
      const out = { repo: g.repo, path: g.path };
      if (g.branch) out.branch = g.branch;
      if (g.host && g.host !== "github.com") out.host = g.host;
      if (g.worktrees > 0) out.worktrees = g.worktrees;
      if (g.paths.length > 1) out.clones = g.paths.sort();
      return out;
    })
    .sort((a, b) => a.repo.localeCompare(b.repo));

  return { repos, roots: existingSafeRoots };
}

function resolveWindowsCmdShimEntry(cmdPath) {
  try {
    const content = readFileSync(cmdPath, "utf8");
    const m = /"%dp0%\\([^"\r\n]+\.(?:m?js|cjs))"/i.exec(content) || /"%~dp0\\([^"\r\n]+\.(?:m?js|cjs))"/i.exec(content);
    if (!m) return null;
    const candidate = resolve(dirname(cmdPath), m[1].replace(/\\/g, "/"));
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function findBinary(name, home = homedir(), platform = osPlatform()) {
  const isWin = platform === "win32";
  const pathDirs = (process.env.PATH || "").split(delimiter).filter(Boolean);
  if (!isWin) {
    for (const extra of EXTRA_POSIX_BINS) {
      const candidate = isAbsolute(extra) ? extra : join(home, extra);
      if (!pathDirs.includes(candidate)) pathDirs.push(candidate);
    }
  }
  // Prefer native `.EXE` over `.CMD`/`.BAT` on Windows so npm shims don't shadow native binaries.
  const exts = isWin
    ? [
        ".EXE",
        ...(process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((e) => e.trim().toUpperCase())
          .filter((e) => e && e !== ".EXE"),
      ]
    : [""];

  for (const dir of pathDirs) {
    for (const ext of exts) {
      const full = join(dir, isWin ? `${name}${ext}` : name);
      try {
        accessSync(full, isWin ? fsConstants.F_OK : fsConstants.X_OK);
        const st = lstatSync(full);
        if (st.isFile() || st.isSymbolicLink()) return full;
      } catch {
        // continue
      }
    }
  }
  return null;
}

export function resolveCommandExec(nameOrPath, home = homedir(), platform = osPlatform()) {
  const isPath = nameOrPath.includes("/") || nameOrPath.includes("\\");
  const bin = isPath ? nameOrPath : findBinary(nameOrPath, home, platform);
  if (!bin) return null;
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(bin)) {
    const jsEntry = resolveWindowsCmdShimEntry(bin);
    if (!jsEntry) return null;
    return { cmd: process.execPath, prefixArgs: [jsEntry] };
  }
  return { cmd: bin, prefixArgs: [] };
}

function runFoundBinary(bin, args, platform = osPlatform()) {
  const resolved = resolveCommandExec(bin, homedir(), platform);
  if (!resolved) return null;
  return execFileSync(resolved.cmd, [...resolved.prefixArgs, ...args], {
    encoding: "utf8",
    timeout: 2500,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Strictly extract a numeric semver string or fall back to `"installed"`.
 * Never echoes arbitrary CLI stdout (which could contain paths or banners).
 */
export function extractVersion(raw) {
  const first = String(raw || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!first) return "installed";
  const m = SEMVER_RE.exec(first);
  return m ? m[1] : "installed";
}

export function detectClis(home = homedir(), platform = osPlatform()) {
  if (process.env.AGENT_KIT_SKIP_CLI_PROBE === "1") return {};
  const clis = {};
  for (const spec of TRACKED_CLIS) {
    const bin = findBinary(spec.name, home, platform);
    if (!bin) continue;
    try {
      const out = runFoundBinary(bin, spec.args, platform);
      clis[spec.name] = out === null ? "installed" : extractVersion(out);
    } catch {
      clis[spec.name] = "installed";
    }
  }
  return clis;
}

/**
 * Return ONLY abstract peer labels (never SSH targets, IPs, or hostnames).
 */
export function detectHerdrPeers(home = homedir(), platform = osPlatform()) {
  if (process.env.AGENT_KIT_SKIP_CLI_PROBE === "1") return [];
  const bin = findBinary("herdr", home, platform);
  if (!bin) return [];
  try {
    const out = runFoundBinary(bin, ["machine", "list", "--json"], platform);
    if (!out) return [];
    const parsed = JSON.parse(out);
    if (!Array.isArray(parsed)) return [];
    const labels = new Set();
    for (const m of parsed) {
      if (!m || typeof m !== "object" || m.enabled === false) continue;
      const lbl = sanitizeTag(m.label);
      if (lbl) labels.add(lbl);
    }
    return [...labels].sort().slice(0, 16);
  } catch {
    return [];
  }
}

export function resolveRoots(optsRoots, cfg, home = homedir()) {
  let rawRoots;
  if (Array.isArray(optsRoots) && optsRoots.length) {
    rawRoots = optsRoots;
  } else if (process.env.AGENT_KIT_REPO_ROOTS) {
    rawRoots = process.env.AGENT_KIT_REPO_ROOTS.split(delimiter)
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (Array.isArray(cfg.roots) && cfg.roots.length) {
    rawRoots = cfg.roots.map(String).filter(Boolean);
  } else {
    rawRoots = [join(home, "dev")];
  }
  for (const r of rawRoots) {
    if (isNetworkPath(r)) {
      throw new Error("network/UNC paths are not allowed as repository roots");
    }
    if (!isAbsoluteOrTildePath(r)) {
      throw new Error(`repository root "${r}" must be an absolute path or start with "~/"`);
    }
  }
  return rawRoots;
}

export function resolveCapabilities(optsCaps, cfg) {
  const raw = [];
  if (Array.isArray(cfg.capabilities)) raw.push(...cfg.capabilities);
  if (process.env.AGENT_KIT_CAPS) {
    raw.push(...process.env.AGENT_KIT_CAPS.split(","));
  }
  if (Array.isArray(optsCaps)) raw.push(...optsCaps);
  const uniq = new Set();
  for (const item of raw) {
    const tag = sanitizeTag(item);
    if (tag) uniq.add(tag);
    if (uniq.size >= MAX_CAPABILITIES) break;
  }
  return [...uniq].sort();
}

export function collectMachineRecord(opts = {}, deps = {}) {
  const home = deps.home || homedir();
  const platform = deps.platform || osPlatform();
  const cfg = deps.config !== undefined ? deps.config : readMachineConfig(defaultMachineConfigPath(home));
  const explicitLabel = opts.machine ?? cfg.label;
  const machine = normalizeMachineId(explicitLabel, deps.hostname || hostname());
  const os = normalizePlatform(platform);
  const arch = String(deps.arch || osArch());
  const rawTier = sanitizeTag(
    opts.tier || cfg.tier || (os === "macos" && /macbook|air/i.test(machine) ? "laptop" : "workstation"),
  );
  const tier = rawTier || "workstation";
  const rawRoots = resolveRoots(opts.roots, cfg, home);
  const capabilities = resolveCapabilities(opts.caps, cfg);
  const clis = deps.clis !== undefined ? deps.clis : detectClis(home, platform);
  const herdrPeers = deps.herdrPeers !== undefined ? deps.herdrPeers : detectHerdrPeers(home, platform);
  const scanned =
    deps.repos !== undefined
      ? { repos: deps.repos, roots: deps.roots || [] }
      : scanRepos(rawRoots, home, platform);
  const ramGb = Math.round((deps.totalmem ?? totalmem()) / 1024 ** 3);
  const updatedAt = (deps.now || new Date()).toISOString();

  return {
    schema: MACHINE_SCHEMA,
    machine,
    os,
    arch,
    tier,
    ram_gb: ramGb,
    node: process.version,
    capabilities,
    clis,
    herdr_peers: herdrPeers,
    roots: scanned.roots,
    repos: scanned.repos,
    updated_at: updatedAt,
  };
}

export function buildMachineLabels(record) {
  // Freshness (`online`/`stale`/`offline`) is computed dynamically from `updated_at`
  // by `board.mjs machines`, so we deliberately do NOT stamp a static `status=online`
  // label that would stay misleading on an offline machine's card.
  const labels = {
    kind: "machine",
    machine: record.machine,
    os: record.os,
    arch: record.arch,
    tier: record.tier,
    repos: String(record.repos.length),
  };
  for (const spec of TRACKED_CLIS) {
    if (spec.labelKey && record.clis?.[spec.name]) {
      labels[spec.labelKey] = "1";
    }
  }
  for (const cap of (record.capabilities || []).slice(0, MAX_CAPABILITIES)) {
    labels[`cap_${cap.replace(/-/g, "_")}`] = "1";
  }
  return labels;
}

export function diffManagedMachineLabels(prevLabels, nextLabels) {
  const unset = [];
  for (const k of Object.keys(prevLabels || {})) {
    if ((k.startsWith("cli_") || k.startsWith("cap_") || k === "status") && !(k in nextLabels)) {
      unset.push(k);
    }
  }
  return { set: nextLabels, unset };
}

/**
 * Format a machine card strictly within `@vercel/board`'s 10,000-character limit
 * (`MAX_CARD_CHARS = 9500`), progressively eliding the human bullet list and then
 * optional per-repo fields rather than ever slicing JSON.
 */
export function formatMachineCard(record, maxChars = MAX_CARD_CHARS) {
  const cliNames = Object.keys(record.clis || {});
  const capsPart = record.capabilities?.length ? ` · caps: ${record.capabilities.join(", ")}` : "";
  const peersPart = record.herdr_peers?.length
    ? `\nHerdr peers: ${record.herdr_peers.map((p) => cleanLine(p, 40)).join(", ")}`
    : "";
  const header = cleanLine(
    `[${record.machine}] ${record.os}/${record.arch} · ${record.tier} · ${record.repos.length} repos · clis: ${cliNames.join(", ") || "none"}${capsPart} · ${record.updated_at.slice(0, 16)}Z`,
    400,
  );

  const repoLines = record.repos.length
    ? record.repos
        .map((r) => {
          const wt = r.worktrees ? ` (+${r.worktrees} wt)` : "";
          const br = r.branch ? ` [${cleanLine(r.branch, 60)}]` : "";
          return `- ${cleanLine(r.repo, 120)} -> ${cleanLine(r.path, 120)}${br}${wt}`;
        })
        .join("\n")
    : "- (no repositories found)";

  const safeJson = (obj) => JSON.stringify(obj).replace(/`/g, "\\u0060");

  const fullJson = safeJson(record);
  const fullCard = `${header}${peersPart}\n\nRepos:\n${repoLines}\n\n\`\`\`json\n${fullJson}\n\`\`\``;
  if (fullCard.length <= maxChars) return fullCard;

  // Level 2: elide duplicate human bullet list, keep full structured JSON intact.
  const noListCard = `${header}${peersPart}\n\n(${record.repos.length} repos — see json block)\n\n\`\`\`json\n${fullJson}\n\`\`\``;
  if (noListCard.length <= maxChars) return noListCard;

  // Level 3: compact per-repo entries to `{ repo, path }` (dropping optional branch/host/clones)
  // while keeping every repository discoverable and valid JSON.
  const compactedRecord = {
    ...record,
    repos: record.repos.map((r) => ({ repo: r.repo, path: r.path })),
  };
  const compactJson = safeJson(compactedRecord);
  const compactCard = `${header}\n\n(${record.repos.length} repos — compact json)\n\n\`\`\`json\n${compactJson}\n\`\`\``;
  if (compactCard.length <= maxChars) return compactCard;

  // Level 4: for very large inventories (100+ repos), keep every canonical `{ repo }`
  // without repeating per-repo paths so discovery still covers 100% of repos under 10k chars.
  const minimalRecord = {
    ...record,
    repos: record.repos.map((r) => ({ repo: r.repo })),
  };
  const minimalJson = safeJson(minimalRecord);
  const minimalCard = `${header}\n\n(${record.repos.length} repos — minimal json)\n\n\`\`\`json\n${minimalJson}\n\`\`\``;
  if (minimalCard.length <= maxChars) return minimalCard;

  throw new Error(
    `machine card for ${record.machine} (${minimalCard.length} chars) exceeds Board's ${maxChars}-char budget; narrow --root or machine.json roots`,
  );
}

/**
 * Parse and strictly validate ONLY the final anchored ```json ... ``` block at the
 * end of a machine card. Returns null on any missing or malformed field.
 */
export function parseMachineCard(text) {
  const s = String(text || "").trimEnd();
  if (!s.endsWith("```")) return null;
  const openIdx = s.lastIndexOf("```json");
  if (openIdx === -1) return null;
  const tail = s.slice(openIdx);
  const m = /^```json\r?\n([\s\S]*?)\r?\n```$/.exec(tail);
  if (!m || m[1].includes("```")) return null;
  let data;
  try {
    data = JSON.parse(m[1]);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (data.schema !== MACHINE_SCHEMA) return null;
  if (typeof data.machine !== "string" || !sanitizeTag(data.machine)) return null;
  if (typeof data.os !== "string" || typeof data.arch !== "string" || typeof data.tier !== "string") return null;
  if (typeof data.updated_at !== "string") return null;
  if (!Array.isArray(data.repos)) return null;
  if (
    !data.repos.every(
      (r) =>
        r &&
        typeof r === "object" &&
        typeof r.repo === "string" &&
        (r.path === undefined || typeof r.path === "string"),
    )
  ) {
    return null;
  }
  if (!data.clis || typeof data.clis !== "object" || Array.isArray(data.clis)) return null;
  if (!Array.isArray(data.capabilities) || !data.capabilities.every((c) => typeof c === "string")) {
    return null;
  }
  return data;
}

export function computeFreshness(updatedAt, nowMs = Date.now()) {
  const ts = Date.parse(updatedAt || "");
  if (!Number.isFinite(ts)) return { state: "unknown", ageMinutes: null };
  const elapsedMs = nowMs - ts;
  if (elapsedMs < -5 * 60_000) return { state: "unknown", ageMinutes: null };
  const clampedMs = Math.max(0, elapsedMs);
  const ageMin = Math.floor(clampedMs / 60_000);
  if (clampedMs <= 30 * 60_000) return { state: "online", ageMinutes: ageMin };
  if (clampedMs <= 24 * 3600_000) return { state: "stale", ageMinutes: ageMin };
  return { state: "offline", ageMinutes: ageMin };
}

export function matchesRepoFilter(record, query) {
  const q = String(query || "").trim().toLowerCase().replace(/\.git$/, "");
  if (!q) return true;
  for (const r of record.repos || []) {
    const full = String(r.repo || "").toLowerCase();
    const short = full.includes("/") ? full.split("/").pop() : full;
    if (full === q || short === q) return true;
  }
  return false;
}

export function filterMachineRecords(records, filters = {}) {
  const reqCaps = [];
  if (filters.cap) reqCaps.push(filters.cap);
  if (Array.isArray(filters.caps)) reqCaps.push(...filters.caps);
  const wantCaps = reqCaps.map(sanitizeTag).filter(Boolean);

  return records.filter((rec) => {
    if (filters.os && String(rec.os || "").toLowerCase() !== String(filters.os).toLowerCase()) {
      return false;
    }
    if (wantCaps.length) {
      const have = new Set(rec.capabilities || []);
      for (const c of wantCaps) {
        if (!have.has(c)) return false;
      }
    }
    if (filters.cli) {
      const want = String(filters.cli).trim().toLowerCase();
      if (!rec.clis?.[want]) return false;
    }
    if (filters.repo && !matchesRepoFilter(rec, filters.repo)) {
      return false;
    }
    return true;
  });
}

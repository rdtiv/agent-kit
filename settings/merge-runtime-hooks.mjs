#!/usr/bin/env node
// Idempotently install/update agent-kit global hooks and sandbox allow-list for non-Claude
// interactive CLIs:
//   - Antigravity CLI (`agy`):
//     1. Merges the `"agent-kit"` entry into ~/.gemini/config/hooks.json using Antigravity's
//        direct SessionStart handler array schema while preserving all operator-defined hook
//        entries untouched.
//     2. Non-destructively merges absolute-path `permissions.allow` entries into
//        ~/.gemini/antigravity-cli/settings.json so Antigravity's terminal sandbox can read
//        `~/.claude/scripts`, `~/.claude/lib/board`, and `~/.claude/charters` and write
//        `~/dev/handoffs` without overriding operator preferences or deny/ask rules.
//     Verified 2026-12-15 against first-party docs:
//       - https://antigravity.google/docs/hooks/ (global hooks live at ~/.gemini/config/hooks.json;
//         hooks in ~/.gemini/antigravity-cli/settings.json are explicitly NOT loaded)
//       - https://antigravity.google/docs/settings (~/.gemini/antigravity-cli/settings.json holds
//         CLI preferences and permissions)
//       - https://antigravity.google/docs/sandbox/ & https://antigravity.google/docs/permissions
//         (sandbox mounts derive from `permissions.allow` `read_file(<abs>)` / `write_file(<abs>)`;
//         absolute paths are required when the terminal sandbox is enabled)
//       - Antigravity exposes six events (SessionStart, PreToolUse, PostToolUse, PreInvocation,
//         PostInvocation, Stop) and has NO SessionEnd event (`Stop` fires per turn). Checkout on
//         exit is therefore handled by `seat-launch.mjs` (and `board.py sweep` for hard-killed panes).
//   - Grok Build CLI (`grok`): writes the dedicated ~/.grok/hooks/agent-kit.json file
//     (Grok loads ~/.grok/hooks/*.json, so other hook files remain untouched).
//     Verified 2026-12-15: https://docs.grok.com/build/features/hooks
//
// Refuses to overwrite invalid/non-object JSON, symlinks (including dangling symlinks),
// symlinked parent directories under $HOME, or non-regular files.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

const HOME = homedir();

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function checkNoSymlinkParents(dest, label) {
  const rel = relative(HOME, dirname(dest));
  if (!rel || rel.startsWith("..")) return true;
  let cur = HOME;
  for (const part of rel.split(sep).filter(Boolean)) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        console.log(`  ! ${label} parent (${cur}) is a symlink or non-directory — left untouched.`);
        return false;
      }
    } catch (err) {
      if (err && err.code === "ENOENT") break;
      throw err;
    }
  }
  return true;
}

function inspectExisting(dest, label) {
  if (!checkNoSymlinkParents(dest, label)) return { ok: false };
  let st;
  try {
    st = lstatSync(dest);
  } catch (err) {
    if (err && err.code === "ENOENT") return { ok: true, exists: false, mode: 0o600 };
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    console.log(`  ! ${label} is a symlink or non-regular file — left untouched.`);
    return { ok: false };
  }
  return { ok: true, exists: true, mode: st.mode & 0o777 };
}

function atomicWrite(dest, content, mode = 0o600) {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (mode !== 0o600) {
      try {
        chmodSync(tmp, mode);
      } catch {
        // Best-effort on platforms without POSIX modes.
      }
    }
    renameSync(tmp, dest);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup error.
    }
    throw err;
  }
}

function reconcileAntigravityHooks() {
  const label = "~/.gemini/config/hooks.json";
  const dest = join(HOME, ".gemini", "config", "hooks.json");
  const info = inspectExisting(dest, label);
  if (!info.ok) return;

  let doc = {};
  if (info.exists) {
    try {
      const parsed = JSON.parse(readFileSync(dest, "utf8"));
      if (!isPlainObject(parsed)) {
        console.log(`  ! ${label} is not a JSON object — left untouched.`);
        return;
      }
      doc = parsed;
    } catch {
      console.log(`  ! ${label} is not valid JSON — left untouched.`);
      return;
    }
  }

  // Antigravity hooks.json lists SessionStart handlers directly under the event key (no nested `hooks` wrapper).
  const desired = {
    SessionStart: [
      {
        type: "command",
        command: 'node "$HOME/.claude/hooks/runtime-session-start.mjs"',
        timeout: 15,
      },
    ],
  };

  if (JSON.stringify(doc["agent-kit"]) === JSON.stringify(desired)) {
    console.log("antigravity hooks.json: agent-kit already current — no change");
    return;
  }

  doc["agent-kit"] = desired;
  atomicWrite(dest, JSON.stringify(doc, null, 2) + "\n", info.mode);
  console.log("antigravity hooks.json: agent-kit updated (~/.gemini/config/hooks.json)");
}

function reconcileGrokHooks() {
  const label = "~/.grok/hooks/agent-kit.json";
  const dest = join(HOME, ".grok", "hooks", "agent-kit.json");
  const info = inspectExisting(dest, label);
  if (!info.ok) return;

  const desired = {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: 'node "$HOME/.claude/hooks/runtime-session-start.mjs"',
              timeout: 15,
            },
          ],
        },
      ],
      SessionEnd: [
        {
          hooks: [
            {
              type: "command",
              command: 'node "$HOME/.claude/hooks/runtime-session-end.mjs"',
              timeout: 15,
            },
          ],
        },
      ],
    },
  };

  const rendered = JSON.stringify(desired, null, 2) + "\n";
  if (info.exists) {
    let raw;
    try {
      raw = readFileSync(dest, "utf8");
    } catch {
      console.log(`  ! ${label} could not be read — left untouched.`);
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        console.log(`  ! ${label} is not a JSON object — left untouched.`);
        return;
      }
    } catch {
      console.log(`  ! ${label} is not valid JSON — left untouched.`);
      return;
    }
    if (raw === rendered) {
      console.log("grok hooks: agent-kit.json already current — no change");
      return;
    }
  }

  atomicWrite(dest, rendered, info.mode);
  console.log("grok hooks: written to ~/.grok/hooks/agent-kit.json");
}

function toAntigravityPath(p) {
  return resolve(p).replace(/^[A-Za-z]:/, "").replace(/\\/g, "/");
}

function reconcileAntigravitySettings() {
  const label = "~/.gemini/antigravity-cli/settings.json";
  const dest = join(HOME, ".gemini", "antigravity-cli", "settings.json");
  const info = inspectExisting(dest, label);
  if (!info.ok) return;

  let doc = {};
  if (info.exists) {
    try {
      const parsed = JSON.parse(readFileSync(dest, "utf8"));
      if (!isPlainObject(parsed)) {
        console.log(`  ! ${label} is not a JSON object — left untouched.`);
        return;
      }
      doc = parsed;
    } catch {
      console.log(`  ! ${label} is not valid JSON — left untouched.`);
      return;
    }
  }

  if (doc.permissions !== undefined && !isPlainObject(doc.permissions)) {
    console.log(`  ! ${label} permissions is not a JSON object — left untouched.`);
    return;
  }
  const permissions = isPlainObject(doc.permissions) ? doc.permissions : {};
  if (permissions.allow !== undefined && !Array.isArray(permissions.allow)) {
    console.log(`  ! ${label} permissions.allow is not a JSON array — left untouched.`);
    return;
  }

  const desiredAllow = [
    `read_file(${toAntigravityPath(join(HOME, ".claude", "scripts"))})`,
    `read_file(${toAntigravityPath(join(HOME, ".claude", "lib", "board"))})`,
    `read_file(${toAntigravityPath(join(HOME, ".claude", "charters"))})`,
    `write_file(${toAntigravityPath(join(HOME, "dev", "handoffs"))})`,
  ];

  const existingAllow = Array.isArray(permissions.allow) ? permissions.allow : [];
  const missing = desiredAllow.filter((entry) => !existingAllow.includes(entry));
  if (info.exists && missing.length === 0) {
    console.log("antigravity settings.json: sandbox allow-list already current — no change");
    return;
  }

  doc.permissions = {
    ...permissions,
    allow: [...existingAllow, ...missing],
  };
  atomicWrite(dest, JSON.stringify(doc, null, 2) + "\n", info.mode);
  console.log("antigravity settings.json: sandbox allow-list updated (~/.gemini/antigravity-cli/settings.json)");
}

reconcileAntigravityHooks();
reconcileAntigravitySettings();
reconcileGrokHooks();

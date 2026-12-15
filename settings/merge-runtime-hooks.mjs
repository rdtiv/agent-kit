#!/usr/bin/env node
// Idempotently install/update agent-kit global hooks for non-Claude interactive CLIs:
//   - Antigravity CLI (`agy`): merges the `"agent-kit"` entry into ~/.gemini/config/hooks.json
//     while preserving all operator-defined hook entries untouched.
//   - Grok Build CLI (`grok`): writes the dedicated ~/.grok/hooks/agent-kit.json file
//     (Grok loads ~/.grok/hooks/*.json, so other hook files remain untouched).
//
// Refuses to overwrite invalid/non-object JSON or non-regular files/symlinks.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const HOME = homedir();

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function atomicWrite(dest, content) {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, dest);
}

function checkRegularOrMissing(dest, label) {
  let st;
  try {
    st = lstatSync(dest);
  } catch (err) {
    if (err && err.code === "ENOENT") return true;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    console.log(`  ! ${label} is a symlink or non-regular file — left untouched.`);
    return false;
  }
  return true;
}

function reconcileAntigravityHooks() {
  const dest = join(HOME, ".gemini", "config", "hooks.json");
  if (!checkRegularOrMissing(dest, "~/.gemini/config/hooks.json")) return;

  let doc = {};
  if (existsSync(dest)) {
    try {
      const parsed = JSON.parse(readFileSync(dest, "utf8"));
      if (!isPlainObject(parsed)) {
        console.log("  ! ~/.gemini/config/hooks.json is not a JSON object — left untouched.");
        return;
      }
      doc = parsed;
    } catch {
      console.log("  ! ~/.gemini/config/hooks.json is not valid JSON — left untouched.");
      return;
    }
  }

  const desired = {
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
  };

  if (JSON.stringify(doc["agent-kit"]) === JSON.stringify(desired)) {
    console.log("antigravity hooks.json: agent-kit already current — no change");
    return;
  }

  doc["agent-kit"] = desired;
  atomicWrite(dest, JSON.stringify(doc, null, 2) + "\n");
  console.log("antigravity hooks.json: agent-kit updated (~/.gemini/config/hooks.json)");
}

function reconcileGrokHooks() {
  const dest = join(HOME, ".grok", "hooks", "agent-kit.json");
  if (!checkRegularOrMissing(dest, "~/.grok/hooks/agent-kit.json")) return;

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
  if (existsSync(dest)) {
    try {
      if (readFileSync(dest, "utf8") === rendered) {
        console.log("grok hooks: agent-kit.json already current — no change");
        return;
      }
    } catch {
      // Rewrite below.
    }
  }

  atomicWrite(dest, rendered);
  console.log("grok hooks: written to ~/.grok/hooks/agent-kit.json");
}

reconcileAntigravityHooks();
reconcileGrokHooks();

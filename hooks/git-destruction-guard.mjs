#!/usr/bin/env node
/**
 * PreToolUse guard for Bash: deny working-tree-destroying git commands unless
 * they are provably scoped to a mission worktree or scratch space.
 *
 * Origin (2026-07-23, sartora #288): a code-review finder subagent hit the
 * MAIN checkout's dirty tree — another session's uncommitted work — and
 * "fixed" it with `git reset --hard && git clean -fd`, destroying 19 files.
 * With multiple sessions per machine, the main checkout must be treated as
 * potentially holding someone else's live work at all times. Prose rules
 * didn't stop it; this hook does.
 *
 * Allowed automatically: destructive git inside `.claude/worktrees/`,
 * `/tmp`, `/private/tmp`, or a `scratchpad` path (throwaway by contract),
 * judged per git invocation via `-C <path>`, a preceding `cd <path>`, or
 * the call's cwd. Everything else destructive → deny with guidance. The
 * operator can always run the command themselves in a terminal.
 */

import { resolve } from "node:path";

const SAFE_PATH = /(\.claude\/worktrees\/|^\/tmp\/|^\/private\/tmp\/|\/scratchpad(\/|$))/;

// Match `git [global flags...] <subcommand> <rest...>` on a quote/heredoc-scrubbed segment.
const GIT_INVOCATION =
  /\bgit\b(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree)(?:=\S+|\s+\S+)|--no-pager|--bare|--literal-pathspecs|-p))*\s+([a-z][a-z0-9-]*)\b([\s\S]*)/i;

function stripHeredocs(cmd) {
  // Remove heredoc bodies (`<<EOF ... EOF`, `<<-'END' ... END`) so prose inside
  // commit messages or script templates is never mistaken for live shell commands.
  const lines = cmd.split("\n");
  const out = [];
  let delim = null;
  let stripTabs = false;
  for (const line of lines) {
    if (delim !== null) {
      const check = stripTabs ? line.replace(/^\t+/, "") : line;
      if (check.trim() === delim) {
        delim = null;
        stripTabs = false;
      }
      continue;
    }
    out.push(line);
    const m = line.match(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2(?![A-Za-z0-9_])/);
    if (m) {
      stripTabs = m[1] === "-";
      delim = m[3];
    }
  }
  return out.join("\n");
}

function scrubQuotes(seg) {
  return seg.replace(/"(?:\\.|[^"\\])*"/g, ' "" ').replace(/'[^']*'/g, " '' ");
}

function isDestructiveGit(scrubbed) {
  const m = scrubbed.match(GIT_INVOCATION);
  if (!m) return false;
  const sub = m[1].toLowerCase();
  const rest = m[2] || "";

  if (sub === "reset") {
    return /(?:^|\s)--(?:hard|merge)(?=\s|$)/.test(rest);
  }
  if (sub === "clean") {
    // Dry-run (`-n`, `-nd`, `-ndf`, `--dry-run`) never deletes anything.
    if (/(?:^|\s)(?:-[a-zA-Z]*n|--dry-run\b)/.test(rest)) return false;
    return /(?:^|\s)(?:-[a-zA-Z]*f|--force\b)/.test(rest);
  }
  if (sub === "checkout") {
    return (
      /(?:^|\s)(?:--\s+)?\.(?=\s|$)/.test(rest) ||
      /(?:^|\s)-f(?=\s|$)/.test(rest) ||
      /(?:^|\s)--\s+\S/.test(rest)
    );
  }
  if (sub === "stash") {
    return /^\s*(?:drop|clear)\b/.test(rest);
  }
  if (sub === "restore") {
    // Index-only (`--staged` / `-S` without `--worktree` / `-W`) is safe.
    const staged = /(?:^|\s)(?:--staged|-S)(?=\s|$)/.test(rest);
    const worktree = /(?:^|\s)(?:--worktree|-W)(?=\s|$)/.test(rest);
    return !(staged && !worktree);
  }
  return false;
}

function updateCwdFromCd(seg, currentCwd) {
  const m = seg.trim().match(/^cd(?:\s+(--)\s+|\s+)?(?:"([^"]+)"|'([^']+)'|(\S+))?\s*$/);
  if (!m) return currentCwd;
  const target = m[2] ?? m[3] ?? m[4] ?? "";
  if (!target || target === "-" || target.startsWith("~")) return "";
  return currentCwd ? resolve(currentCwd, target) : target;
}

const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => {
  let input = {};
  try {
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    process.exit(0);
  }
  if (input.tool_name !== "Bash") process.exit(0);
  const rawCommand = String(input.tool_input?.command || "");
  if (!/\bgit\b/.test(rawCommand)) process.exit(0);

  const command = stripHeredocs(rawCommand);
  let effectiveCwd = String(input.cwd || "");
  let sawCdInChain = false;

  // Walk compound command chains preserving separators (`&&`, `||`, `;`, `\n`).
  // A `cd <path>` ONLY proves the new cwd for commands following `&&`.
  // Across `||`, `;`, or `\n`, an earlier `cd` may have failed (leaving bash in the
  // main checkout) or succeeded into an unsafe path, so cwd becomes unproved (`""`)
  // and destructive git is conservatively denied unless `-C <safe>` is explicit.
  const parts = command.split(/(\&\&|\|\||;|\n)/);
  for (let i = 0; i < parts.length; i += 2) {
    const trimmed = (parts[i] || "").trim();
    const nextSep = parts[i + 1] || "";

    if (trimmed) {
      if (/^cd(?:\s|$)/.test(trimmed) && !trimmed.includes("|")) {
        sawCdInChain = true;
        if (nextSep === "&&") {
          effectiveCwd = updateCwdFromCd(trimmed, effectiveCwd);
        } else {
          effectiveCwd = "";
        }
      } else {
        const pipeParts = trimmed.split("|");
        for (const seg of pipeParts) {
          if (!/\bgit\b/.test(seg)) continue;

          const scrubbed = scrubQuotes(seg);
          if (!isDestructiveGit(scrubbed)) continue;

          const cFlag = seg.match(/-C\s+("[^"]+"|'[^']+'|\S+)/);
          const rawTarget = cFlag ? cFlag[1].replace(/^["']|["']$/g, "") : null;
          const target = rawTarget
            ? (effectiveCwd ? resolve(effectiveCwd, rawTarget) : rawTarget)
            : effectiveCwd;

          if (target && SAFE_PATH.test(target + "/")) continue;

          process.stdout.write(
            JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason:
                  "git-destruction-guard: this command would destroy working-tree state outside a " +
                  "mission worktree or scratch path. The main checkout may hold ANOTHER session's " +
                  "uncommitted work (a review agent once wiped 19 files this way). If you hit dirty " +
                  "tree state, REPORT it — never clear it. Destructive git is allowed only under " +
                  ".claude/worktrees/, /tmp, or a scratchpad path (use `git -C <worktree> …`). " +
                  "If this must run against the main checkout, the operator runs it by hand.",
              },
            }),
          );
          process.exit(0);
        }
      }
    }

    if (nextSep && nextSep !== "&&" && sawCdInChain) {
      effectiveCwd = "";
      sawCdInChain = false;
    }
  }
  process.exit(0);
});

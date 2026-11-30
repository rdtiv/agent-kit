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
 * judged per git invocation via explicit `-C <path>` / `--work-tree=<path>`,
 * an unambiguous top-level `cd <static-path> && ...` chain, or the call's cwd.
 * Everything else destructive → deny with guidance (failing closed on unmodeled
 * `cd`, subshells, conditional branches, or dynamic path expressions).
 */

import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const SAFE_PATH = /(\.claude\/worktrees\/|^\/tmp\/|^\/private\/tmp\/|\/scratchpad(\/|$))/;

function canonicalizePath(rawPath) {
  if (!rawPath) return "";
  const abs = resolve(rawPath);
  // Walk up to the nearest existing ancestor so symlinks (e.g. `/tmp/link -> /repo`)
  // and `..` segments (`/tmp/../repo`) are fully resolved before SAFE_PATH checking.
  const tail = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(cur.slice(parent.length).replace(/^\/+/, ""));
    cur = parent;
  }
  try {
    const real = realpathSync(cur);
    return tail.length ? resolve(real, ...tail) : real;
  } catch {
    return abs;
  }
}

const DENY_REASON =
  "git-destruction-guard: this command would destroy working-tree state outside a " +
  "mission worktree or scratch path. The main checkout may hold ANOTHER session's " +
  "uncommitted work (a review agent once wiped 19 files this way). If you hit dirty " +
  "tree state, REPORT it — never clear it. Destructive git is allowed only under " +
  ".claude/worktrees/, /tmp, or a scratchpad path (use `git -C <worktree> …`). " +
  "If this must run against the main checkout, the operator runs it by hand.";

const SCOPE_OPEN_KEYWORDS = new Set(["if", "then", "elif", "else", "case", "for", "while", "until", "do"]);
const SCOPE_CLOSE_KEYWORDS = new Set(["fi", "esac", "done"]);
const WRAPPER_COMMANDS = new Set(["env", "command", "builtin", "nohup", "time", "nice", "sudo", "exec", "xargs"]);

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

/**
 * Lightweight shell tokenizer that respects single/double quotes, backslash escapes,
 * comments, control operators (`&&`, `||`, `|&`, `;`, `\n`, `|`, `&`, `(`, `)`),
 * and extracts command substitutions (`$(...)` and `` `...` ``) for recursive inspection.
 */
function tokenizeShell(src) {
  const tokens = [];
  const substitutions = [];
  let i = 0;
  const n = src.length;

  function readParenSubst(startIdx) {
    // startIdx points right after `$(`
    let j = startIdx;
    let depth = 1;
    let sq = false;
    let dq = false;
    while (j < n && depth > 0) {
      const ch = src[j];
      if (sq) {
        if (ch === "'") sq = false;
        j++;
        continue;
      }
      if (ch === "\\" && j + 1 < n) {
        j += 2;
        continue;
      }
      if (dq) {
        if (ch === '"') dq = false;
        else if (ch === "$" && src[j + 1] === "(") {
          depth++;
          j += 2;
          continue;
        }
        j++;
        continue;
      }
      if (ch === "'") sq = true;
      else if (ch === '"') dq = true;
      else if (ch === "(") depth++;
      else if (ch === ")") depth--;
      j++;
    }
    const inner = src.slice(startIdx, depth === 0 ? j - 1 : j);
    return { inner, nextIdx: j, unclosed: depth !== 0 };
  }

  function readBacktickSubst(startIdx) {
    let j = startIdx;
    let inner = "";
    while (j < n) {
      const ch = src[j];
      if (ch === "\\" && j + 1 < n) {
        inner += src[j + 1];
        j += 2;
        continue;
      }
      if (ch === "`") {
        return { inner, nextIdx: j + 1, unclosed: false };
      }
      inner += ch;
      j++;
    }
    return { inner, nextIdx: j, unclosed: true };
  }

  while (i < n) {
    const ch = src[i];

    // Skip spaces and tabs (newline is a command separator).
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }

    // Comment to end of line.
    if (ch === "#") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }

    // Operators.
    if (ch === "\n") {
      tokens.push({ type: "op", value: "\n" });
      i++;
      continue;
    }
    if (ch === "&" && src[i + 1] === "&") {
      tokens.push({ type: "op", value: "&&" });
      i += 2;
      continue;
    }
    if (ch === "|" && src[i + 1] === "|") {
      tokens.push({ type: "op", value: "||" });
      i += 2;
      continue;
    }
    if (ch === "|" && src[i + 1] === "&") {
      tokens.push({ type: "op", value: "|&" });
      i += 2;
      continue;
    }
    if (ch === ";" && src[i + 1] === ";") {
      tokens.push({ type: "op", value: ";;" });
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }

    // Word token (may combine unquoted, single-quoted, double-quoted, and substitution spans).
    let value = "";
    let hasQuotes = false;
    let hasDynamic = false;
    while (i < n) {
      const c = src[i];
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\n" ||
        c === ";" ||
        c === "|" ||
        c === "&" ||
        c === "(" ||
        c === ")"
      ) {
        break;
      }
      if (c === "'") {
        hasQuotes = true;
        i++;
        while (i < n && src[i] !== "'") {
          value += src[i++];
        }
        if (i < n) i++;
        continue;
      }
      if (c === '"') {
        hasQuotes = true;
        i++;
        while (i < n && src[i] !== '"') {
          if (src[i] === "\\" && i + 1 < n) {
            value += src[i + 1];
            i += 2;
            continue;
          }
          if (src[i] === "$" && src[i + 1] === "(") {
            hasDynamic = true;
            const sub = readParenSubst(i + 2);
            substitutions.push(sub.inner);
            value += "$(" + sub.inner + ")";
            i = sub.nextIdx;
            continue;
          }
          if (src[i] === "`") {
            hasDynamic = true;
            const sub = readBacktickSubst(i + 1);
            substitutions.push(sub.inner);
            value += "`" + sub.inner + "`";
            i = sub.nextIdx;
            continue;
          }
          if (src[i] === "$") hasDynamic = true;
          value += src[i++];
        }
        if (i < n) i++;
        continue;
      }
      if (c === "\\" && i + 1 < n) {
        if (src[i + 1] === "\n") {
          i += 2;
          continue;
        }
        value += src[i + 1];
        i += 2;
        continue;
      }
      if (c === "$" && src[i + 1] === "(") {
        hasDynamic = true;
        const sub = readParenSubst(i + 2);
        substitutions.push(sub.inner);
        value += "$(" + sub.inner + ")";
        i = sub.nextIdx;
        continue;
      }
      if (c === "`") {
        hasDynamic = true;
        const sub = readBacktickSubst(i + 1);
        substitutions.push(sub.inner);
        value += "`" + sub.inner + "`";
        i = sub.nextIdx;
        continue;
      }
      if (c === "$") hasDynamic = true;
      value += c;
      i++;
    }
    if (!hasQuotes && (value === "{" || value === "}")) {
      tokens.push({ type: "op", value });
    } else {
      tokens.push({ type: "word", value, hasQuotes, hasDynamic });
    }
  }

  return { tokens, substitutions };
}

function isEnvAssignment(tok) {
  return tok.type === "word" && !tok.hasQuotes && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value);
}

function isGitBinary(val) {
  return val === "git" || /(?:^|\/)git$/.test(val);
}

/**
 * Given a single simple-command's word tokens, return an array of parsed git invocations
 * (handles direct `git ...`, `FOO=1 git ...`, `env/command/sudo/xargs git ...`).
 */
function extractGitInvocations(words) {
  const results = [];
  let idx = 0;
  while (idx < words.length) {
    // Strip leading env assignments (`FOO=bar`).
    while (idx < words.length && isEnvAssignment(words[idx])) idx++;
    if (idx >= words.length) break;

    const head = words[idx];
    if (head.type !== "word") break;

    // Skip wrapper commands (`env`, `command`, `sudo`, `xargs`, etc.), while failing closed
    // if a wrapper changes working directory (e.g. `env -C <dir>` or `env --chdir=<dir>`).
    if (!head.hasQuotes && WRAPPER_COMMANDS.has(head.value)) {
      const wrapper = head.value;
      idx++;
      while (idx < words.length && (isEnvAssignment(words[idx]) || words[idx].value.startsWith("-"))) {
        const opt = words[idx].value;
        idx++;
        if (wrapper === "env" && (opt === "-C" || opt === "--chdir")) {
          // Directory-changing wrapper: do not inherit outer cwd; push a synthetic dynamic `-C`
          // marker by advancing past the dir arg and letting inspectGitInvocation fail closed.
          if (idx < words.length) idx++;
          return words.slice(idx).length && isGitBinary(words[idx]?.value)
            ? [[{ type: "word", value: "-C", hasQuotes: false, hasDynamic: false }, { type: "word", value: "$ENV_CHDIR", hasQuotes: false, hasDynamic: true }, ...words.slice(idx + 1)]]
            : [];
        }
        if (wrapper === "env" && opt.startsWith("--chdir=")) {
          return words.slice(idx).length && isGitBinary(words[idx]?.value)
            ? [[{ type: "word", value: "-C", hasQuotes: false, hasDynamic: false }, { type: "word", value: "$ENV_CHDIR", hasQuotes: false, hasDynamic: true }, ...words.slice(idx + 1)]]
            : [];
        }
        const takesArg =
          (wrapper === "env" && (opt === "-u" || opt === "--unset" || opt === "-S")) ||
          (wrapper === "sudo" && (opt === "-u" || opt === "-g" || opt === "-h" || opt === "-p")) ||
          (wrapper === "nice" && opt === "-n") ||
          (wrapper === "xargs" && (opt === "-I" || opt === "-L" || opt === "-n" || opt === "-P" || opt === "-d"));
        if (takesArg && idx < words.length) {
          idx++;
        }
      }
      continue;
    }

    if (isGitBinary(head.value)) {
      results.push(words.slice(idx + 1));
    }
    break;
  }
  return results;
}

function inspectGitInvocation(args, effectiveCwd) {
  let i = 0;
  let explicitDir = null;
  let explicitWorkTree = null;
  let explicitDirDynamic = false;

  // Parse git global options before the subcommand.
  while (i < args.length) {
    const tok = args[i];
    const v = tok.value;
    if (v === "-C" && i + 1 < args.length) {
      const dirTok = args[i + 1];
      if (dirTok.hasDynamic || dirTok.value.startsWith("~")) {
        explicitDirDynamic = true;
      } else {
        explicitDir = explicitDir ? resolve(explicitDir, dirTok.value) : dirTok.value;
      }
      i += 2;
      continue;
    }
    if (v.startsWith("-C") && v.length > 2) {
      const dirVal = v.slice(2);
      if (tok.hasDynamic || dirVal.startsWith("~")) {
        explicitDirDynamic = true;
      } else {
        explicitDir = explicitDir ? resolve(explicitDir, dirVal) : dirVal;
      }
      i++;
      continue;
    }
    if (v === "--work-tree" && i + 1 < args.length) {
      const wtTok = args[i + 1];
      explicitWorkTree = wtTok.hasDynamic || wtTok.value.startsWith("~") ? "" : wtTok.value;
      i += 2;
      continue;
    }
    if (v.startsWith("--work-tree=")) {
      const wtVal = v.slice("--work-tree=".length);
      explicitWorkTree = tok.hasDynamic || wtVal.startsWith("~") ? "" : wtVal;
      i++;
      continue;
    }
    if ((v === "-c" || v === "--git-dir" || v === "--namespace" || v === "--super-prefix") && i + 1 < args.length) {
      i += 2;
      continue;
    }
    if (v.startsWith("-")) {
      i++;
      continue;
    }
    break;
  }

  if (i >= args.length) return { destructive: false };
  const sub = args[i].value.toLowerCase();
  const rest = args.slice(i + 1).map((t) => t.value);

  let destructive = false;
  if (sub === "reset") {
    destructive = rest.some((a) => a === "--hard" || a === "--merge");
  } else if (sub === "clean") {
    const dryRun = rest.some((a) => a === "--dry-run" || (/^-[a-zA-Z]+$/.test(a) && a.includes("n")));
    const force = rest.some((a) => a === "--force" || (/^-[a-zA-Z]+$/.test(a) && a.includes("f")));
    destructive = !dryRun && force;
  } else if (sub === "checkout") {
    const dashDashIdx = rest.indexOf("--");
    const hasPathspecAfterDashDash = dashDashIdx !== -1 && dashDashIdx < rest.length - 1;
    const hasDot = rest.includes(".");
    const hasForce = rest.includes("-f") || rest.includes("--force");
    destructive = hasPathspecAfterDashDash || hasDot || hasForce;
  } else if (sub === "stash") {
    const stashAction = rest.find((a) => !a.startsWith("-")) || "";
    destructive = stashAction === "drop" || stashAction === "clear";
  } else if (sub === "restore") {
    const staged = rest.some((a) => a === "--staged" || a === "-S");
    const worktree = rest.some((a) => a === "--worktree" || a === "-W");
    destructive = !(staged && !worktree);
  }

  if (!destructive) return { destructive: false };

  // Compute canonicalized target directory for this destructive git command
  // (combining effectiveCwd, -C, and --work-tree, resolving `..` and symlinks).
  if (explicitDirDynamic) {
    return { destructive: true, safe: false };
  }
  const baseDir = explicitDir
    ? (explicitDir.startsWith("/") ? resolve(explicitDir) : (effectiveCwd ? resolve(effectiveCwd, explicitDir) : ""))
    : effectiveCwd;

  if (explicitWorkTree !== null) {
    if (!explicitWorkTree) return { destructive: true, safe: false };
    const resolvedWt = explicitWorkTree.startsWith("/")
      ? resolve(explicitWorkTree)
      : (baseDir ? resolve(baseDir, explicitWorkTree) : "");
    const canonicalWt = canonicalizePath(resolvedWt);
    return { destructive: true, safe: Boolean(canonicalWt && SAFE_PATH.test(canonicalWt + "/")) };
  }

  const canonicalTarget = canonicalizePath(baseDir);
  return { destructive: true, safe: Boolean(canonicalTarget && SAFE_PATH.test(canonicalTarget + "/")) };
}

function parseSimpleCdTarget(words, currentCwd) {
  // Accepts only `cd <static-path>` or `cd -- <static-path>` (with optional `-L`/`-P`).
  let idx = 1;
  while (idx < words.length && !words[idx].hasQuotes && (words[idx].value === "-L" || words[idx].value === "-P")) {
    idx++;
  }
  if (idx < words.length && !words[idx].hasQuotes && words[idx].value === "--") {
    idx++;
  }
  // Must have exactly one static target argument; `cd`, `cd -`, `cd ~`, `cd $VAR`, or extra args fail closed.
  if (idx !== words.length - 1) return "";
  const targetTok = words[idx];
  const target = targetTok.value;
  if (!target || target === "-" || target.startsWith("~") || targetTok.hasDynamic) return "";
  if (target.startsWith("/")) return resolve(target);
  return currentCwd ? resolve(currentCwd, target) : "";
}

function shouldDenyCommand(command, initialCwd) {
  const { tokens, substitutions } = tokenizeShell(command);

  // Recursively inspect every command substitution (`$(...)` and `` `...` ``).
  // If `cd` appears anywhere in the outer command, fail closed (`""`) inside substitutions
  // so a preceding `cd` to an unsafe directory cannot inherit a safe initialCwd.
  const subCwd = /\bcd\b/.test(command) ? "" : initialCwd;
  for (const subCmd of substitutions) {
    if (shouldDenyCommand(subCmd, subCwd)) return true;
  }

  // Group tokens into simple commands separated by operators.
  const segments = [];
  let currentWords = [];
  for (const tok of tokens) {
    if (tok.type === "op") {
      segments.push({ words: currentWords, nextOp: tok.value });
      currentWords = [];
    } else {
      currentWords.push(tok);
    }
  }
  if (currentWords.length > 0) {
    segments.push({ words: currentWords, nextOp: "" });
  }

  let effectiveCwd = initialCwd;
  let scopeDepth = 0;
  let sawCdInChain = false;
  let prevOp = "";

  for (const { words, nextOp } of segments) {
    // Track control-flow scope depth (`if`/`then`/`else`/`for`/`while`/`case`, `(` / `{`).
    let cleanWords = words;
    while (cleanWords.length > 0 && !cleanWords[0].hasQuotes) {
      const kw = cleanWords[0].value;
      if (SCOPE_OPEN_KEYWORDS.has(kw)) {
        scopeDepth++;
        cleanWords = cleanWords.slice(1);
        continue;
      }
      if (SCOPE_CLOSE_KEYWORDS.has(kw)) {
        scopeDepth = Math.max(0, scopeDepth - 1);
        if (sawCdInChain) effectiveCwd = "";
        cleanWords = cleanWords.slice(1);
        continue;
      }
      break;
    }

    if (cleanWords.length > 0) {
      // First: always inspect for git invocations (never skip a segment).
      for (const gitArgs of extractGitInvocations(cleanWords)) {
        const verdict = inspectGitInvocation(gitArgs, effectiveCwd);
        if (verdict.destructive && !verdict.safe) {
          return true;
        }
      }

      // Second: track `cd` / `pushd` / `popd` transitions conservatively.
      let headIdx = 0;
      while (headIdx < cleanWords.length && isEnvAssignment(cleanWords[headIdx])) headIdx++;
      const cmdTok = cleanWords[headIdx];
      if (cmdTok && !cmdTok.hasQuotes) {
        const cmdName = cmdTok.value;
        if (cmdName === "cd") {
          sawCdInChain = true;
          // `cd` proves the next cwd ONLY at top level (scopeDepth === 0), not after `||`/`|`/`&`
          // (where `cd` may be skipped or run in a subshell), and directly followed by `&&`.
          const prevAllowsProof = prevOp === "" || prevOp === ";" || prevOp === "\n" || prevOp === "&&";
          if (scopeDepth === 0 && prevAllowsProof && nextOp === "&&") {
            effectiveCwd = parseSimpleCdTarget(cleanWords.slice(headIdx), effectiveCwd);
          } else {
            effectiveCwd = "";
          }
        } else if (cmdName === "pushd" || cmdName === "popd") {
          sawCdInChain = true;
          effectiveCwd = "";
        }
      }
    }

    // Track paren/brace subshell depth and reset cwd on non-`&&` boundaries after any `cd`.
    if (nextOp === "(" || nextOp === "{") {
      scopeDepth++;
    } else if (nextOp === ")" || nextOp === "}") {
      scopeDepth = Math.max(0, scopeDepth - 1);
      if (sawCdInChain) effectiveCwd = "";
    } else if (nextOp && nextOp !== "&&" && sawCdInChain) {
      effectiveCwd = "";
    }
    prevOp = nextOp;
  }

  return false;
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
  const initialCwd = String(input.cwd || "");

  if (shouldDenyCommand(command, initialCwd)) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: DENY_REASON,
        },
      }),
    );
  }
  process.exit(0);
});

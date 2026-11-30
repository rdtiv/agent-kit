#!/usr/bin/env node
/**
 * Check a seat in and out on the team's Vercel Board, post status updates, and
 * fetch handoffs across machines — directly via the @vercel/board SDK.
 *
 * Design rules (aligned with @vercel/board@0.57.0):
 * - One live thread per seat in `<repo>/status`.
 * - State labels (`state`, `seat`, `machine`, `closed`, `handoff_att`, `handoff_at`)
 *   live ONLY on the thread's root card — never on replies, because Board label
 *   filters match any message in a thread or its root.
 * - Replies keep the chronological trail and bump thread activity; the root card
 *   is edited in parallel so channel views always show the seat's latest status.
 * - Cross-Mac continuity: `checkin` / `status` / `checkout` recover an open
 *   `seat=<seat>` thread from Board when local state is absent or stale, so Mini
 *   and Air share one live thread until explicit `checkout`.
 * - Fail-open: Board trouble never stops a seat; every command exits 0 and prints
 *   what went wrong.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const STATES = new Set(["working", "blocked", "done", "handoff", "off"]);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const HANDOFFS = join(homedir(), "dev", "handoffs");

const USAGE = `Usage: node ~/.claude/scripts/board.mjs checkin [--channel <path>] [--seat <name>] [--dry-run]
       node ~/.claude/scripts/board.mjs status <working|blocked|done|handoff|off> "<line>" [--attach <file>] [--channel <path>] [--no-sync] [--seat <name>] [--dry-run]
       node ~/.claude/scripts/board.mjs checkout ["<line>"] [--channel <path>] [--seat <name>] [--dry-run]
       node ~/.claude/scripts/board.mjs fetch-handoff [--channel <path>] [--seat <name>] [--dry-run]
       node ~/.claude/scripts/board.mjs read [--channel <path>] [--label k=v] [--limit <n>] [--json] [--dry-run]

Can also be invoked via the compatible shim: uv run python ~/.claude/scripts/board.py ...
Board trouble never stops a seat: every command exits 0 and prints what went wrong.`;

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
  // RFC 8941 profile name: a letter, then up to 31 letters, numbers, or hyphens.
  let p = String(seat || "seat")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+/, "");
  if (!/^[a-z]/.test(p)) p = `s-${p}`;
  return p.slice(0, 32).replace(/-+$/, "") || "seat";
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
  return join(HANDOFFS, project, "board", `${seat}.json`);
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

async function openBoard() {
  const sdk = await loadBoardSdk();
  if (!sdk?.board) {
    console.log(
      "board: @vercel/board SDK is not installed (run ./install.sh to install ~/.claude/lib/board)",
    );
    return null;
  }
  const url = process.env.BOARD_URL?.trim();
  const team = process.env.BOARD_SCOPE?.trim();
  const name = process.env.BOARD_NAME?.trim();
  const opts = {};
  if (!url && team) opts.team = team;
  if (name) opts.name = name;
  return sdk.board(opts);
}

function errMsg(err) {
  if (!err) return "unknown error";
  const msg = err.message || String(err);
  const hint = err.hint ? ` (${err.hint})` : "";
  return `${msg}${hint}`.slice(0, 260);
}

function isOpenSeatThread(t) {
  const root = t?.message;
  if (!root?.id) return false;
  const labels = root.labels || {};
  return labels.closed !== "true" && labels.state !== "off";
}

async function listSeatThreads(b, channel, seat) {
  try {
    const res = await b.threads({ channel, label: { seat }, limit: 20 });
    return Array.isArray(res?.threads) ? res.threads : [];
  } catch {
    return [];
  }
}

async function findOpenSeatThreads(b, channel, seat) {
  const threads = await listSeatThreads(b, channel, seat);
  // Board returns threads with latest activity last; return newest first.
  return threads.filter(isOpenSeatThread).reverse();
}

function formatThreadSummary(t) {
  const m = t?.message;
  if (!m) return "";
  const firstLine = String(m.text || "").split("\n")[0];
  const state = m.labels?.state ? ` [${m.labels.state}]` : "";
  const replies = typeof t.replies === "number" ? ` (${t.replies} ${t.replies === 1 ? "reply" : "replies"})` : "";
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

function parseArgs(rawArgv) {
  const args = [];
  const opts = {
    dry: false,
    noSync: false,
    json: false,
    channel: null,
    seat: null,
    project: null,
    role: null,
    attach: null,
    id: null,
    limit: 20,
    labels: {},
  };

  for (let i = 0; i < rawArgv.length; i++) {
    const a = rawArgv[i];
    if (a === "--dry-run") {
      opts.dry = true;
    } else if (a === "--no-sync") {
      opts.noSync = true;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--channel" && i + 1 < rawArgv.length) {
      opts.channel = rawArgv[++i];
    } else if (a === "--seat" && i + 1 < rawArgv.length) {
      opts.seat = rawArgv[++i];
    } else if (a === "--project" && i + 1 < rawArgv.length) {
      opts.project = rawArgv[++i];
    } else if (a === "--role" && i + 1 < rawArgv.length) {
      opts.role = rawArgv[++i];
    } else if (a === "--attach" && i + 1 < rawArgv.length) {
      opts.attach = rawArgv[++i];
    } else if (a === "--id" && i + 1 < rawArgv.length) {
      opts.id = rawArgv[++i];
    } else if (a === "--limit" && i + 1 < rawArgv.length) {
      const n = Number.parseInt(rawArgv[++i], 10);
      if (Number.isFinite(n) && n > 0) opts.limit = n;
    } else if (a === "--label" && i + 1 < rawArgv.length) {
      const kv = rawArgv[++i];
      const eq = kv.indexOf("=");
      if (eq > 0) opts.labels[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else {
      args.push(a);
    }
  }
  return { args, opts };
}

async function cmdCheckin(ctx) {
  const { channel, seat, role, machine, tf, dry } = ctx;
  const me = { role, machine };
  const stamp = formatClock();
  const profile = profileSlug(seat);
  const text = cardText(seat, "working", "checked in", me);

  if (dry) {
    console.log(`would lookup open thread in ${channel} for seat=${seat}`);
    console.log(
      `would post ${channel} ${text} --as ${profile} labels=state=working,seat=${seat},machine=${machine}`,
    );
    console.log(`would read ${channel} --limit 8`);
    return;
  }

  const b = await openBoard();
  if (!b) return;
  const client = b.as(profile);

  const openThreads = await findOpenSeatThreads(b, channel, seat);
  let threadId = null;

  if (openThreads.length > 0) {
    // Reuse the newest open thread (works seamlessly across Mini <-> Air and restarts).
    const primary = openThreads[0].message;
    threadId = primary.id;
    const prevLabels = primary.labels || {};
    const labelSet = {};
    if (prevLabels.state !== "working") labelSet.state = "working";
    if (prevLabels.machine !== machine) labelSet.machine = machine;

    const ops = [
      client.reply(threadId, { text: `[${seat}] checked in on ${machine}` }),
      client.edit(threadId, text),
    ];
    if (Object.keys(labelSet).length > 0) {
      ops.push(client.label(threadId, { set: labelSet }));
    }
    // Close any extra stale open duplicates so each seat has only one open thread.
    for (const dup of openThreads.slice(1)) {
      ops.push(
        client.label(dup.message.id, { set: { state: "off", closed: "true" } }),
        client.edit(dup.message.id, cardText(seat, "off", "superseded by new check-in", me)),
      );
    }
    const results = await Promise.allSettled(ops);
    const failed = results.find((r) => r.status === "rejected");
    if (failed) {
      console.log(`board: resumed with warning: ${errMsg(failed.reason)}`);
    }
    writeThreadFile(tf, { channel, thread: threadId, at: stamp, role, machine, state: "working" });
    console.log(`board: ${seat} checked in on ${channel} (resumed ${threadId})`);
  } else {
    try {
      const msg = await client.post(channel, {
        text,
        labels: { state: "working", seat, machine },
      });
      threadId = msg?.id || null;
      if (threadId) {
        writeThreadFile(tf, { channel, thread: threadId, at: stamp, role, machine, state: "working" });
      } else {
        console.log("board: the check-in posted, but its id was missing; status posts will start new threads");
      }
      console.log(`board: ${seat} checked in on ${channel}`);
    } catch (err) {
      console.log(`board: check-in failed: ${errMsg(err)}`);
      return;
    }
  }

  await printRecentThreads(b, channel, 8);
}

async function cmdStatus(ctx) {
  const { args, opts, channel, explicit, home, elsewhere, seat, role, machine, known, tf, dry } = ctx;
  const state = args[1] || "";
  const line = args[2] || "";
  if (!STATES.has(state) || !line) {
    console.log(`board: status needs a state (${[...STATES].sort().join(", ")}) and a line`);
    return;
  }

  const attachFile = opts.attach && existsSync(opts.attach) && statSync(opts.attach).isFile()
    ? opts.attach
    : null;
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
  const card = cardText(seat, state, line, info);
  let threadId = known.thread || null;

  if (dry) {
    if (attachFile) console.log(`would upload ${attachFile}`);
    if (threadId) {
      console.log(`would reply ${threadId} [${seat}] ${line} --as ${profile}${opts.noSync ? " --no-sync" : ""}`);
      console.log(`would edit ${threadId} ${card} --as ${profile}`);
      const labelKeys = [];
      if (known.state !== state) labelKeys.push(`state=${state}`);
      if (attachFile && basename(attachFile) === `${seat}.md`) {
        labelKeys.push("handoff_att=<uploaded>", "handoff_at=<timestamp>");
      }
      if (labelKeys.length > 0) {
        console.log(`would label ${threadId} ${labelKeys.join(" ")} --as ${profile}`);
      }
    } else {
      console.log(
        `would post ${home} ${card} --as ${profile} labels=state=${state},seat=${seat},machine=${machine}`,
      );
    }
    return;
  }

  const b = await openBoard();
  if (!b) return;
  const client = b.as(profile);

  // Recover open thread from Board if this machine has no local state yet.
  let remoteMachine = null;
  if (!threadId) {
    const openThreads = await findOpenSeatThreads(b, home, seat);
    if (openThreads.length > 0) {
      threadId = openThreads[0].message.id;
      known.state = openThreads[0].message.labels?.state;
      remoteMachine = openThreads[0].message.labels?.machine || null;
      info.machine = machine;
    }
  }
  const liveCard = cardText(seat, state, line, info);

  let uploaded = null;
  if (attachFile) {
    try {
      uploaded = await client.upload({
        data: new Uint8Array(readFileSync(attachFile)),
        name: basename(attachFile),
      });
    } catch (err) {
      console.log(`board: attachment upload failed (${errMsg(err)}); posting without it`);
    }
  }

  if (!threadId) {
    const labels = { state, seat, machine };
    if (uploaded && uploaded.name === `${seat}.md`) {
      labels.handoff_att = uploaded.id;
      labels.handoff_at = new Date().toISOString();
    }
    try {
      const msg = await client.post(home, {
        text: liveCard,
        labels,
        ...(uploaded ? { attachments: [uploaded.id] } : {}),
        ...(opts.id ? { id: opts.id } : {}),
        ...(opts.noSync ? { noSync: true } : {}),
      });
      if (msg?.id) {
        writeThreadFile(tf, {
          channel: home,
          thread: msg.id,
          at: formatClock(),
          role: info.role,
          machine,
          state,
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
  if (known.state !== state) labelSet.state = state;
  if (remoteMachine && remoteMachine !== machine) labelSet.machine = machine;

  if (uploaded) {
    // When attaching a handoff, post the reply first so handoff_at matches its exact timestamp.
    let replyMsg;
    try {
      replyMsg = await client.reply(threadId, replyOpts);
    } catch (err) {
      console.log(`board: post failed: ${errMsg(err)}`);
      return;
    }
    if (uploaded.name === `${seat}.md`) {
      labelSet.handoff_att = uploaded.id;
      labelSet.handoff_at = replyMsg?.createdAt || new Date().toISOString();
    }
    const updateOps = [client.edit(threadId, liveCard)];
    if (Object.keys(labelSet).length > 0) {
      updateOps.push(client.label(threadId, { set: labelSet }));
    }
    const settled = await Promise.allSettled(updateOps);
    for (const r of settled) {
      if (r.status === "rejected") {
        console.log(`board: could not update the card: ${errMsg(r.reason)}`);
      }
    }
  } else {
    // No attachment: run reply, card edit, and conditional label update in parallel.
    const ops = [client.reply(threadId, replyOpts), client.edit(threadId, liveCard)];
    if (Object.keys(labelSet).length > 0) {
      ops.push(client.label(threadId, { set: labelSet }));
    }
    const [replyRes, ...rest] = await Promise.allSettled(ops);
    if (replyRes.status === "rejected") {
      console.log(`board: post failed: ${errMsg(replyRes.reason)}`);
      return;
    }
    for (const r of rest) {
      if (r.status === "rejected") {
        console.log(`board: could not update the card: ${errMsg(r.reason)}`);
      }
    }
  }

  writeThreadFile(tf, {
    channel: home,
    thread: threadId,
    at: known.at || formatClock(),
    role: info.role,
    machine,
    state,
  });
  console.log(`board: ${state} posted`);
}

function archiveLocalHandoff(project, seat) {
  const handoff = join(HANDOFFS, project, `${seat}.md`);
  if (!existsSync(handoff)) return;
  const closedDir = join(HANDOFFS, project, "closed");
  mkdirSync(closedDir, { recursive: true });
  const stamp = formatArchiveStamp();
  let dest = join(closedDir, `${stamp}-${seat}.md`);
  let n = 2;
  while (existsSync(dest)) {
    dest = join(closedDir, `${stamp}-${seat}-${n}.md`);
    n++;
  }
  renameSync(handoff, dest);
  console.log(`board: handoff moved to ${dest}`);
}

async function cmdCheckout(ctx) {
  const { args, channel, home, elsewhere, project, seat, role, machine, known, tf, dry } = ctx;
  if (elsewhere) {
    console.log(`board: check-out is on the seat's own thread; ${channel} is left as it is`);
  }
  const line = args[1] || "checked out";
  const stamp = formatClock();
  const profile = profileSlug(seat);
  const info = { role: known.role || role, machine: known.machine || machine };
  const card = cardText(seat, "off", line, info);
  let threadId = known.thread || null;

  if (dry) {
    if (threadId) {
      console.log(`would reply ${threadId} [${seat}] ${line} · ${stamp} --as ${profile}`);
      console.log(`would edit ${threadId} ${card} --as ${profile}`);
      console.log(`would label ${threadId} state=off closed=true --as ${profile}`);
    } else {
      console.log(`would post ${home} ${card} --as ${profile} labels=state=off,seat=${seat},closed=true`);
    }
    return;
  }

  const b = await openBoard();
  if (!b) return;
  const client = b.as(profile);

  if (!threadId) {
    const openThreads = await findOpenSeatThreads(b, home, seat);
    if (openThreads.length > 0) threadId = openThreads[0].message.id;
  }

  if (threadId) {
    const [replyRes, editRes, labelRes] = await Promise.allSettled([
      client.reply(threadId, { text: `[${seat}] ${line} · ${stamp}` }),
      client.edit(threadId, card),
      client.label(threadId, { set: { state: "off", closed: "true" } }),
    ]);
    if (replyRes.status === "rejected" && labelRes.status === "rejected") {
      console.log(`board: check-out failed: ${errMsg(replyRes.reason)}`);
      return;
    }
    if (editRes.status === "rejected") {
      console.log(`board: could not update the card: ${errMsg(editRes.reason)}`);
    }
    if (labelRes.status === "rejected") {
      console.log(`board: could not close the thread labels: ${errMsg(labelRes.reason)}`);
    }
  } else {
    try {
      await client.post(home, {
        text: card,
        labels: { state: "off", seat, machine, closed: "true" },
      });
    } catch (err) {
      console.log(`board: check-out failed: ${errMsg(err)}`);
      return;
    }
  }

  try {
    unlinkSync(tf);
  } catch {
    // already absent
  }
  archiveLocalHandoff(project, seat);
  console.log(`board: ${seat} checked out`);
}

async function cmdFetchHandoff(ctx) {
  const { project, seat, channel, dry } = ctx;
  const localPath = join(HANDOFFS, project, `${seat}.md`);

  if (dry) {
    console.log(`would read ${channel} label=seat=${seat} limit=20`);
    console.log(`would download latest open ${seat}.md into ${localPath} (atomic temp-file swap)`);
    return;
  }

  const b = await openBoard();
  if (!b) return;

  let threads;
  try {
    const res = await b.threads({ channel, label: { seat }, limit: 20 });
    threads = Array.isArray(res?.threads) ? res.threads : [];
  } catch (err) {
    console.log(`board: could not read ${channel}: ${errMsg(err)}`);
    return;
  }

  const openRoots = threads
    .map((t) => t?.message)
    .filter((m) => m?.id && (m.labels || {}).closed !== "true");

  // Fast path: O(1) lookup from root labels stamped on upload (`handoff_att` + `handoff_at`).
  let best = null; // { when: string, attId: string }
  for (const root of openRoots) {
    const attId = root.labels?.handoff_att;
    const when = root.labels?.handoff_at || root.createdAt || "";
    if (attId && (!best || when > best.when)) {
      best = { when, attId };
    }
  }

  // Legacy fallback: threads written before `handoff_att` root labels existed.
  if (!best && openRoots.length > 0) {
    const expectedName = `${seat}.md`;
    const fetched = await Promise.allSettled(openRoots.map((r) => b.thread(r.id)));
    for (const r of fetched) {
      if (r.status !== "fulfilled" || !r.value) continue;
      const msgs = [r.value.message, ...(Array.isArray(r.value.replies) ? r.value.replies : [])];
      for (const msg of msgs) {
        if (!msg || !Array.isArray(msg.attachments)) continue;
        for (const att of msg.attachments) {
          if (att?.name !== expectedName || typeof att.id !== "string") continue;
          const when = String(msg.createdAt || "");
          if (!best || when > best.when) {
            best = { when, attId: att.id };
          }
        }
      }
    }
  }

  if (!best) {
    console.log(`board: no open handoff for ${seat} on ${channel}`);
    return;
  }

  const boardMs = Date.parse(best.when);
  if (existsSync(localPath)) {
    const localMs = statSync(localPath).mtimeMs;
    if (Number.isFinite(boardMs) && localMs >= boardMs) {
      console.log(`board: the handoff here is the newest (${localPath})`);
      return;
    }
  }

  // Atomic download: write to temp file first, ONLY rotate existing local file after download succeeds.
  mkdirSync(dirname(localPath), { recursive: true });
  const tmpPath = `${localPath}.tmp.${process.pid}`;
  try {
    const res = await b.download(best.attId);
    if (!res || !res.ok) {
      const detail = res ? `HTTP ${res.status}` : "empty response";
      console.log(`board: download failed: ${detail}`);
      return;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    writeFileSync(tmpPath, buf);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    console.log(`board: download failed: ${errMsg(err)}`);
    return;
  }

  if (existsSync(localPath)) {
    const prevPath = localPath.replace(/\.md$/, ".md.prev");
    renameSync(localPath, prevPath);
    console.log(`board: Board has a newer handoff; the copy here is kept as ${prevPath}`);
  }
  renameSync(tmpPath, localPath);
  console.log(`board: fetched the handoff of ${best.when.slice(0, 16)} to ${localPath}`);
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
    const res = await b.threads({
      channel,
      ...(labelPairs.length ? { label: opts.labels } : {}),
      limit: opts.limit,
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const list = Array.isArray(res?.threads) ? res.threads : [];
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

export async function main(rawArgv = process.argv.slice(2)) {
  const { args, opts } = parseArgs(rawArgv);
  const sub = args[0];
  if (!sub || !["checkin", "status", "checkout", "fetch-handoff", "read"].includes(sub)) {
    console.log(USAGE);
    return;
  }

  const project = opts.project || projectNameFromCwd(process.cwd());
  const explicit = normalizeChannel(opts.channel);
  const defaultChannel = `${channelSlug(project)}/status`;
  const channel = explicit || defaultChannel;

  if (!process.env.BOARD_URL?.trim() && !process.env.BOARD_SCOPE?.trim() && !opts.dry) {
    console.log(
      "board: neither BOARD_URL nor BOARD_SCOPE is set; if the login has several teams, the post may be refused.",
    );
  }

  if (sub === "read") {
    await cmdRead({ channel, opts, dry: opts.dry });
    return;
  }

  const seat = opts.seat;
  if (!seat) {
    console.log("board: this session has no seat name, so it does not check in. Run /rename <seat> first.");
    return;
  }

  const role = opts.role || "session";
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
  else if (sub === "status") await cmdStatus(ctx);
  else if (sub === "checkout") await cmdCheckout(ctx);
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    console.log(`board: unexpected error: ${errMsg(err)}`);
    process.exit(0);
  });
}

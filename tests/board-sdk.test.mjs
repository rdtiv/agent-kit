#!/usr/bin/env node
/**
 * End-to-end integration tests for scripts/board.mjs (and scripts/board.py)
 * exercising the real @vercel/board@0.81.0 SDK over HTTP, hosted Vercel URL +
 * Keychain/DPoP CLI fallback, fault-injection recovery, and (on Node >= 22.18)
 * the real @vercel/board/backend-local SQLite server.
 */

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(TEST_DIR, "..");

function cleanSeatEnv(overrides = {}) {
  const env = { ...process.env };
  for (const k of [
    "AGENT_KIT_SEAT",
    "AGENT_KIT_ROLE",
    "AGENT_KIT_RUNTIME",
    "AGENT_KIT_LAUNCH_ID",
    "AGENT_KIT_LAUNCHER_PID",
    "AGENT_KIT_LAUNCHER_PORT",
    "AGENT_KIT_LAUNCHER_START",
    "AGENT_KIT_LAUNCHER_LOCK",
    "AGENT_KIT_CHECKIN_AT",
    "AGENT_KIT_THREAD_FILE",
    "AGENT_KIT_NO_BOARD",
    "GROK_HOOK_EVENT",
    "GROK_WORKSPACE_ROOT",
  ]) {
    delete env[k];
  }
  return { ...env, ...overrides };
}
const BOARD_MJS = join(REPO_DIR, "scripts", "board.mjs");
const MACHINE_REG_MJS = join(REPO_DIR, "scripts", "machine-registry.mjs");

const {
  parseVercelBoardUrl,
  parseRawHttpResponse,
  buildHostedBoardOptions,
  profileSlug,
  seatFileSlug,
  startedBeforeToday,
  isInvalidToken,
  parseDurationMs,
  parseAgeDurationMs,
  isCosSeatName,
  resolveThreadActivityMs,
  formatAgeCompact,
  isOwnedSeatThread,
  parseSweepArgs,
  hasUneditedRootChanges,
  extractLatestLifecycleLabelMs,
  verifyLifecycleFreshness,
  evaluateSweepCandidates,
  normalizeRuntime,
} = await import(pathToFileURL(BOARD_MJS).href);
const {
  MAX_CAPABILITIES,
  MAX_CARD_CHARS,
  buildMachineLabels,
  computeFreshness,
  diffManagedMachineLabels,
  extractVersion,
  filterMachineRecords,
  formatMachineCard,
  normalizeMachineId,
  parseGitRemote,
  parseMachineCard,
  readMachineConfig,
  resolveCommandExec,
  scanRepos,
} = await import(pathToFileURL(MACHINE_REG_MJS).href);

function createMockBoardServer() {
  let nextMsg = 1;
  let nextAtt = 1;
  let clockTick = 0;
  const messages = new Map(); // id -> message
  const attachments = new Map(); // id -> { id, name, type, data: Buffer }
  const calls = [];
  const inboxItems = new Map(); // profile -> Map(threadId -> item)
  const inboxEvents = new Map(); // profile -> Array<{ seq, event }>
  const inboxWaiters = new Map(); // profile -> Set<fn>
  let nextInboxSeq = 0;

  function recordInboxMention(msg) {
    // Match real @vercel/board@0.81.0 profile mention syntax: @<principal-handle>/<profile> (here @test/<profile>).
    const mentions = [...(msg.text || "").matchAll(/@test\/([a-z0-9/_-]+)/gi)].map((m) => m[1].toLowerCase());
    if (!mentions.length) return;
    const threadId = msg.re || msg.id;
    const root = messages.get(threadId) || msg;
    for (const target of new Set(mentions)) {
      if (!inboxItems.has(target)) inboxItems.set(target, new Map());
      const map = inboxItems.get(target);
      const existed = map.has(threadId);
      const item = {
        thread: threadId,
        message: null,
        first: root,
        last: msg,
        unread: true,
        unreadTask: false,
        reasons: ["mention"],
        order: msg.createdAt,
      };
      map.set(threadId, item);
      const seq = String(++nextInboxSeq);
      const ev = { type: "inbox.item", change: existed ? "woke" : "arrived", cursor: seq, item };
      if (!inboxEvents.has(target)) inboxEvents.set(target, []);
      inboxEvents.get(target).push({ seq, event: ev });
      const waiters = inboxWaiters.get(target);
      if (waiters) {
        for (const fn of [...waiters]) fn();
      }
    }
  }
  let failDownloadIds = new Set();
  const clientIds = new Map();
  let failThreadsOnce = false;
  let failLabelsOnce = false;
  let failEventsStatus = 0;
  let forceTruncated = false;
  let simulatePostRace = null;
  let onBeforeLabel = null;
  const threadEvents = new Map(); // threadId -> Array<event>
  const channelEvents = new Map(); // channel -> Array<event>
  let nextEventSeq = 0;
  const DEFAULT_PRINCIPAL = "usr_test";

  const parseProfile = (hdr) => {
    const raw = String(hdr || "").trim();
    if (!raw) return null;
    return raw.split(";")[0].trim() || null;
  };
  const makeBy = (profile, principal = DEFAULT_PRINCIPAL) => ({
    actor: profile ? `${principal}+${profile}` : principal,
    principal,
    profile: profile || null,
  });

  const nextIso = () => new Date(Date.now() + ++clockTick * 1000).toISOString();

  function threadMatchesLabels(root, replies, wanted) {
    const all = [root, ...replies];
    for (const [k, allowed] of Object.entries(wanted)) {
      const matched = all.some((m) => {
        const val = (m.labels || {})[k];
        return val !== undefined && (allowed === null || allowed.includes(val));
      });
      if (!matched) return false;
    }
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const isJson = (req.headers["content-type"] || "").includes("application/json");
    const body = raw.length && isJson ? JSON.parse(raw.toString("utf8")) : null;

    calls.push({
      method: req.method,
      path: u.pathname,
      query: u.search,
      profile: req.headers["x-board-profile"] || null,
      body,
    });

    const json = (status, data) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(data));
    };

    const reqProfile = parseProfile(req.headers["x-board-profile"]);
    const reqBy = makeBy(reqProfile, DEFAULT_PRINCIPAL);

    // GET /me
    if (req.method === "GET" && u.pathname === "/me") {
      return json(200, {
        actor: reqBy.actor,
        principal: reqBy.principal,
        kind: "user",
        handle: reqProfile || "test",
        name: reqProfile || "test",
        avatar: null,
        profile: reqBy.profile,
        expiresAt: null,
        can: {},
      });
    }

    // GET /me/inbox
    if (req.method === "GET" && u.pathname === "/me/inbox") {
      const key = (reqProfile || "test").toLowerCase();
      const unreadOnly = u.searchParams.get("unread") === "true" || u.searchParams.get("unread") === "1";
      const all = [...(inboxItems.get(key)?.values() || [])].filter((it) => !unreadOnly || it.unread);
      const evs = inboxEvents.get(key) || [];
      const cur = evs.length ? evs[evs.length - 1].seq : String(nextInboxSeq);
      return json(200, {
        items: all,
        cursor: cur,
        older: false,
        unread: all.filter((it) => it.unread).length,
      });
    }

    // POST /me/inbox/read
    if (req.method === "POST" && u.pathname === "/me/inbox/read") {
      const key = (reqProfile || "test").toLowerCase();
      const item = inboxItems.get(key)?.get(body?.id);
      if (!item) return json(404, { error: { code: "not_in_inbox", message: "not in inbox" } });
      item.unread = Boolean(body?.unread);
      return json(200, { item });
    }

    // GET /me/inbox/events (poll / wait)
    if (req.method === "GET" && u.pathname === "/me/inbox/events") {
      const key = (reqProfile || "test").toLowerCase();
      const afterNum = Number.parseInt(u.searchParams.get("after") || "", 10);
      const waitSec = Number.parseFloat(u.searchParams.get("wait") || "0");
      const getAfter = () => {
        const list = inboxEvents.get(key) || [];
        const events = Number.isFinite(afterNum)
          ? list.filter((e) => Number.parseInt(e.seq, 10) > afterNum)
          : [];
        const cursor = list.length ? list[list.length - 1].seq : String(nextInboxSeq);
        return { events: events.map((e) => e.event), cursor };
      };
      const immediate = getAfter();
      if (immediate.events.length || !(waitSec > 0)) {
        return json(200, immediate);
      }
      await new Promise((resolveWait) => {
        if (!inboxWaiters.has(key)) inboxWaiters.set(key, new Set());
        const set = inboxWaiters.get(key);
        const timer = setTimeout(() => {
          set.delete(onWake);
          resolveWait();
        }, Math.min(waitSec * 1000, 10_000));
        const onWake = () => {
          clearTimeout(timer);
          set.delete(onWake);
          resolveWait();
        };
        set.add(onWake);
        req.on("close", onWake);
      });
      return json(200, getAfter());
    }

    // POST /messages (post or reply)
    if (req.method === "POST" && u.pathname === "/messages") {
      const parent = body.re ? messages.get(body.re) : null;
      const channel = parent ? parent.channel : body.channel;
      if (simulatePostRace && body.id) {
        const hook = simulatePostRace;
        simulatePostRace = null;
        hook({ channel, body, by: reqBy });
      }
      if (body.id) {
        const key = `${channel}:${body.id}`;
        const prev = clientIds.get(key);
        if (prev) {
          if (prev.text === (body.text || "")) {
            return json(200, { message: prev });
          }
          return json(409, { error: { code: "duplicate_id", message: "that id was already used for a different write" } });
        }
      }
      const id = `msg_${nextMsg++}`;
      const atts = (body.attachments || [])
        .map((aid) => attachments.get(aid))
        .filter(Boolean)
        .map(({ id: aid, name, type, data }) => ({ id: aid, name, type, size: data.length }));
      const msg = {
        id,
        channel,
        re: body.re || null,
        text: body.text || "",
        labels: { ...(body.labels || {}) },
        by: reqBy,
        attachments: atts,
        createdAt: nextIso(),
        version: 1,
        revision: 1,
        noSync: Boolean(body.noSync),
      };
      messages.set(id, msg);
      if (body.id) clientIds.set(`${channel}:${body.id}`, msg);
      recordInboxMention(msg);
      return json(201, { message: msg });
    }

    // POST /messages/:id/edit
    const editMatch = u.pathname.match(/^\/messages\/([^/]+)\/edit$/);
    if (req.method === "POST" && editMatch) {
      const msg = messages.get(editMatch[1]);
      if (!msg) return json(404, { error: { code: "message_not_found", message: "not found" } });
      msg.text = body.text;
      msg.version = Math.max(msg.version || 1, msg.revision || 1) + 1;
      msg.revision = msg.version;
      return json(200, { ok: true });
    }

    // POST /messages/:id/labels
    const labelMatch = u.pathname.match(/^\/messages\/([^/]+)\/labels$/);
    if (req.method === "POST" && labelMatch) {
      if (failLabelsOnce) {
        failLabelsOnce = false;
        return json(500, { error: { code: "internal", message: "simulated label failure" } });
      }
      const msg = messages.get(labelMatch[1]);
      if (!msg) return json(404, { error: { code: "message_not_found", message: "not found" } });
      if (onBeforeLabel) {
        const hook = onBeforeLabel;
        onBeforeLabel = null;
        hook({ msg, body, by: reqBy });
      }
      if (body.if && typeof body.if === "object") {
        for (const [k, expected] of Object.entries(body.if)) {
          const actual = Object.prototype.hasOwnProperty.call(msg.labels, k) ? msg.labels[k] : null;
          if (actual !== expected) {
            return json(409, { error: { code: "label_conflict", message: `label ${k} changed` } });
          }
        }
      }
      for (const [k, v] of Object.entries(body.set || {})) {
        msg.labels[k] = v;
      }
      for (const k of body.unset || []) {
        delete msg.labels[k];
      }
      msg.version = Math.max(msg.version || 1, msg.revision || 1) + 1;
      const tid = msg.re || msg.id;
      const ev = {
        cursor: String(++nextEventSeq),
        type: "labels.changed",
        createdAt: nextIso(),
        payload: {
          id: msg.id,
          ...(body.set ? { set: { ...body.set } } : {}),
          ...(body.unset ? { unset: [...body.unset] } : {}),
        },
        message: msg,
      };
      if (!threadEvents.has(tid)) threadEvents.set(tid, []);
      threadEvents.get(tid).push(ev);
      if (!channelEvents.has(msg.channel)) channelEvents.set(msg.channel, []);
      channelEvents.get(msg.channel).push(ev);
      return json(200, { ok: true, labels: msg.labels });
    }

    // GET /events
    if (req.method === "GET" && u.pathname === "/events") {
      if (failEventsStatus) {
        const st = failEventsStatus;
        return json(st, { error: { code: st === 501 ? "not_supported" : "internal", message: `simulated ${st}` } });
      }
      const chan = u.searchParams.get("channel");
      const reId = u.searchParams.get("re");
      const lastN = Number.parseInt(u.searchParams.get("last") || "0", 10);
      let list = [];
      if (reId) list = threadEvents.get(reId) || [];
      else if (chan) list = channelEvents.get(chan) || [];
      const events = lastN > 0 ? list.slice(-lastN) : list;
      const cursor = events.length ? events[events.length - 1].cursor : String(nextEventSeq);
      return json(200, { events, cursor });
    }

    // GET /threads
    if (req.method === "GET" && u.pathname === "/threads") {
      if (failThreadsOnce) {
        failThreadsOnce = false;
        return json(500, { error: { code: "internal", message: "simulated threads failure" } });
      }
      const channel = u.searchParams.get("channel");
      const limit = Number.parseInt(u.searchParams.get("limit") || "20", 10);
      const wanted = {};
      for (const lv of u.searchParams.getAll("label")) {
        const eq = lv.indexOf("=");
        if (eq > 0) {
          wanted[lv.slice(0, eq)] = lv.slice(eq + 1).split("|");
        } else {
          wanted[lv] = null;
        }
      }
      const roots = [...messages.values()].filter((m) => !m.re && (!channel || m.channel === channel));
      const summaries = [];
      for (const root of roots) {
        const replies = [...messages.values()].filter((m) => m.re === root.id);
        if (!threadMatchesLabels(root, replies, wanted)) continue;
        summaries.push({
          message: root,
          replies: replies.length,
          last: replies.length ? replies[replies.length - 1] : null,
        });
      }
      if (forceTruncated) {
        return json(200, { threads: summaries.slice(-limit), cursor: "cur_more", older: true });
      }
      return json(200, { threads: summaries.slice(-limit), cursor: null, older: false });
    }

    // GET /messages/:id
    const threadMatch = u.pathname.match(/^\/messages\/([^/]+)$/);
    if (req.method === "GET" && threadMatch) {
      const root = messages.get(threadMatch[1]);
      if (!root) return json(404, { error: { code: "message_not_found", message: "not found" } });
      const replies = [...messages.values()].filter((m) => m.re === root.id);
      return json(200, { message: root, replies, cursor: null, schedules: [] });
    }

    // POST /attachments
    if (req.method === "POST" && u.pathname === "/attachments") {
      const aid = `att_00000000-0000-4000-8000-${String(nextAtt++).padStart(12, "0")}`;
      const headerName = req.headers["x-board-filename"];
      const name = decodeURIComponent(
        typeof headerName === "string" && headerName
          ? headerName
          : u.searchParams.get("name") || "file.bin",
      );
      const type = req.headers["content-type"] || "application/octet-stream";
      const rec = { id: aid, name, type, data: raw };
      attachments.set(aid, rec);
      return json(201, { attachment: { id: aid, name, type, size: raw.length } });
    }

    // GET /attachments/:id
    const attMatch = u.pathname.match(/^\/attachments\/([^/]+)$/);
    if (req.method === "GET" && attMatch) {
      const rec = attachments.get(attMatch[1]);
      if (!rec) return json(404, { error: { code: "not_found", message: "missing" } });
      if (failDownloadIds.has(rec.id)) {
        return json(500, { error: { code: "download_error", message: "simulated outage" } });
      }
      res.statusCode = 200;
      res.setHeader("content-type", rec.type);
      res.end(rec.data);
      return;
    }

    return json(404, { error: { code: "not_found", message: `${req.method} ${u.pathname}` } });
  });

  function seedMessage({ channel, re = null, text = "", labels = {}, attachments: atts = [], by, clientId = null }) {
    const id = `msg_${nextMsg++}`;
    const msg = {
      id,
      channel,
      re,
      text,
      labels: { ...labels },
      ...(by !== undefined ? { by } : {}),
      attachments: atts,
      createdAt: nextIso(),
      revision: 1,
      noSync: false,
    };
    messages.set(id, msg);
    if (clientId) clientIds.set(`${channel}:${clientId}`, msg);
    return msg;
  }

  function seedAttachment(name, content) {
    const aid = `att_00000000-0000-4000-8000-${String(nextAtt++).padStart(12, "0")}`;
    const data = Buffer.from(content, "utf8");
    const rec = { id: aid, name, type: "text/markdown", data };
    attachments.set(aid, rec);
    return { id: aid, name, type: rec.type, size: data.length };
  }

  return {
    server,
    calls,
    messages,
    attachments,
    threadEvents,
    channelEvents,
    makeBy,
    seedMessage,
    seedAttachment,
    setOnBeforeLabel(fn) { onBeforeLabel = fn; },
    setFailEventsStatus(st) { failEventsStatus = st; },
    setFailDownload: (ids) => {
      failDownloadIds = new Set(ids);
    },
    setFailThreadsOnce: (v) => {
      failThreadsOnce = v;
    },
    setFailLabelsOnce: (v) => {
      failLabelsOnce = v;
    },
    setForceTruncated: (v) => {
      forceTruncated = v;
    },
    setSimulatePostRace: (fn) => {
      simulatePostRace = fn;
    },
  };
}

const scratch = mkdtempSync(join(tmpdir(), "agent-kit-board-test-"));
const homeMini = join(scratch, "home-mini");
const homeAir = join(scratch, "home-air");
const repoCwd = join(scratch, "My.App");
mkdirSync(homeMini, { recursive: true });
mkdirSync(homeAir, { recursive: true });
mkdirSync(repoCwd, { recursive: true });

const mock = createMockBoardServer();
await new Promise((r) => mock.server.listen(0, "127.0.0.1", r));
const { port } = mock.server.address();
const boardUrl = `http://127.0.0.1:${port}`;

async function runBoard(home, args, envExtra = {}) {
  const { stdout } = await execFileAsync("node", [BOARD_MJS, ...args], {
    cwd: repoCwd,
    env: {
      ...process.env,
      HOME: home,
      BOARD_URL: boardUrl,
      BOARD_TOKEN: "test-token",
      ...envExtra,
    },
    encoding: "utf8",
    timeout: 15_000,
  });
  return stdout;
}

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

try {
  // 1. Checkin on Mini creates one thread, no /channels call.
  const out1 = await runBoard(homeMini, ["checkin", "--seat", "app-cos", "--project", "My.App", "--role", "cos"]);
  check("checkin posts root card without redundant channels create", () => {
    assert.match(out1, /app-cos checked in on my-app\/status/);
    assert.equal(mock.calls.filter((c) => c.path === "/channels").length, 0);
    const root = mock.messages.get("msg_1");
    assert.equal(root.channel, "my-app/status");
    assert.equal(root.labels.state, "working");
    assert.equal(root.labels.seat, "app-cos");
    assert.match(root.text, /^\[app-cos\] working · checked in · cos on /);
  });

  // 2. Same-state status skips redundant /labels call and NEVER puts state= on reply.
  const labelsBefore = mock.calls.filter((c) => c.path.endsWith("/labels")).length;
  const out2 = await runBoard(homeMini, ["status", "working", "PR 42 open", "--seat", "app-cos", "--project", "My.App", "--role", "cos"]);
  check("same-state status replies cleanly with no state label on reply and skips /labels write", () => {
    assert.match(out2, /board: working posted/);
    const labelsAfter = mock.calls.filter((c) => c.path.endsWith("/labels")).length;
    assert.equal(labelsAfter, labelsBefore, "should skip /labels when state is unchanged");
    const reply = mock.messages.get("msg_2");
    assert.equal(reply.re, "msg_1");
    assert.deepEqual(reply.labels, {}, "reply must not carry state= or seat= labels");
    assert.match(mock.messages.get("msg_1").text, /PR 42 open/);
  });

  // 3. Cross-Mac check-in on Air (no local state file) resumes msg_1 instead of creating an orphan.
  const out3 = await runBoard(homeAir, ["checkin", "--seat", "app-cos", "--project", "My.App", "--role", "cos"]);
  check("cross-Mac checkin resumes existing open thread instead of creating a duplicate", () => {
    assert.match(out3, /resumed msg_1/);
    const roots = [...mock.messages.values()].filter((m) => !m.re && m.channel === "my-app/status");
    assert.equal(roots.length, 1);
  });

  // 4. Handoff upload stamps handoff_att + handoff_at on root card; Air fetches in O(1) calls.
  const handoffMini = join(homeMini, "dev", "handoffs", "My.App", "app-cos.md");
  mkdirSync(dirname(handoffMini), { recursive: true });
  writeFileSync(handoffMini, "# app-cos, generation 2: handoff\nBoard v2 content\n", "utf8");
  await runBoard(homeMini, [
    "status", "handoff", "state: ready · next: ship", "--attach", handoffMini,
    "--seat", "app-cos", "--project", "My.App", "--role", "cos",
  ]);
  const ATT1 = "att_00000000-0000-4000-8000-000000000001";
  check("status --attach stamps handoff_att and handoff_at on root card", () => {
    const root = mock.messages.get("msg_1");
    assert.equal(root.labels.state, "handoff");
    assert.equal(root.labels.handoff_att, ATT1);
    assert.ok(root.labels.handoff_at);
  });

  const threadGetsBefore = mock.calls.filter((c) => /^\/messages\/[^/]+$/.test(c.path)).length;
  const outFetch1 = await runBoard(homeAir, ["fetch-handoff", "--seat", "app-cos", "--project", "My.App"]);
  const handoffAir = join(homeAir, "dev", "handoffs", "My.App", "app-cos.md");
  check("fetch-handoff uses root handoff_att label in O(1) when no newer reply landed", () => {
    assert.match(outFetch1, /fetched the handoff/);
    const threadGetsAfter = mock.calls.filter((c) => /^\/messages\/[^/]+$/.test(c.path)).length;
    assert.equal(threadGetsAfter, threadGetsBefore, "should not scan individual threads when handoff_att is provably fresh");
    assert.equal(readFileSync(handoffAir, "utf8"), "# app-cos, generation 2: handoff\nBoard v2 content\n");
  });

  // 5. Atomic download: if download fails, existing older untracked local file is NOT renamed to .md.prev!
  rmSync(join(homeAir, "dev", "handoffs", "My.App", "board", "app-cos.handoff.json"), { force: true });
  writeFileSync(handoffAir, "OLDER LOCAL COPY\n", "utf8");
  const past = new Date(Date.now() - 600_000);
  utimesSync(handoffAir, past, past);
  mock.setFailDownload([ATT1]);
  const outFail = await runBoard(homeAir, ["fetch-handoff", "--seat", "app-cos", "--project", "My.App"]);
  check("failed fetch-handoff download preserves local handoff without rotating to .md.prev", () => {
    assert.match(outFail, /download failed/);
    assert.equal(readFileSync(handoffAir, "utf8"), "OLDER LOCAL COPY\n");
    assert.equal(existsSync(handoffAir.replace(/\.md$/, ".md.prev")), false);
  });

  // 6. Successful overwrite DOES preserve older local copy as .md.prev and swaps in new content.
  mock.setFailDownload([]);
  const outSwap = await runBoard(homeAir, ["fetch-handoff", "--seat", "app-cos", "--project", "My.App"]);
  check("successful newer fetch-handoff keeps old copy as .md.prev and writes new copy", () => {
    assert.match(outSwap, /fetched the handoff/);
    assert.equal(readFileSync(handoffAir, "utf8"), "# app-cos, generation 2: handoff\nBoard v2 content\n");
    assert.equal(readFileSync(handoffAir.replace(/\.md$/, ".md.prev"), "utf8"), "OLDER LOCAL COPY\n");
  });

  // 7. Stale handoff_att vs newer legacy reply attachment (staged Mini/Air upgrade).
  const legacyAtt = mock.seedAttachment("app-cos.md", "NEWER LEGACY HANDOFF\n");
  mock.seedMessage({
    channel: "my-app/status",
    re: "msg_1",
    text: "[app-cos] legacy handoff",
    attachments: [legacyAtt],
  });
  utimesSync(handoffAir, past, past);
  const outLegacy = await runBoard(homeAir, ["fetch-handoff", "--seat", "app-cos", "--project", "My.App"]);
  check("fetch-handoff detects a newer legacy reply attachment even when root has older handoff_att", () => {
    assert.match(outLegacy, /fetched the handoff/);
    assert.equal(readFileSync(handoffAir, "utf8"), "NEWER LEGACY HANDOFF\n");
  });

  // 8. Cross-channel note leaves home thread untouched.
  const outNote = await runBoard(homeMini, [
    "status", "done", "shipped API", "--channel", "Other.Repo/status",
    "--seat", "app-cos", "--project", "My.App", "--role", "cos",
  ]);
  check("cross-channel status posts a note on other-repo/status without mutating home thread", () => {
    assert.match(outNote, /posted on other-repo\/status/);
    const notes = [...mock.messages.values()].filter((m) => m.channel === "other-repo/status");
    assert.equal(notes.length, 1);
    assert.deepEqual(notes[0].labels, { kind: "note", from: "app-cos" });
    assert.equal(mock.messages.get("msg_1").labels.state, "handoff");
  });

  // 9. --no-sync propagates on status reply.
  await runBoard(homeMini, [
    "status", "working", "internal note", "--no-sync",
    "--seat", "app-cos", "--project", "My.App", "--role", "cos",
  ]);
  check("--no-sync propagates through @vercel/board SDK on reply", () => {
    const replies = [...mock.messages.values()].filter((m) => m.re === "msg_1");
    assert.equal(replies[replies.length - 1].noSync, true);
  });

  // 10. Fault injection: failed label on status does NOT record the failed state in local cache;
  //     subsequent healthy retry updates the root label to blocked.
  mock.setFailLabelsOnce(true);
  await runBoard(homeMini, ["status", "blocked", "waiting on review", "--seat", "app-cos", "--project", "My.App", "--role", "cos"]);
  assert.equal(mock.messages.get("msg_1").labels.state, "working", "first call label write was fault-injected");
  await runBoard(homeMini, ["status", "blocked", "still waiting", "--seat", "app-cos", "--project", "My.App", "--role", "cos"]);
  check("failed status label write is not cached as succeeded; retry updates root label", () => {
    assert.equal(mock.messages.get("msg_1").labels.state, "blocked");
  });

  // 11. Fault injection: failed label during checkout does NOT delete local thread file or archive handoff.
  const miniThreadFile = join(homeMini, "dev", "handoffs", "My.App", "board", "app-cos.json");
  mock.setFailLabelsOnce(true);
  const outBadCo = await runBoard(homeMini, ["checkout", "wrapping up", "--seat", "app-cos", "--project", "My.App", "--role", "cos"]);
  check("checkout keeps local state and handoff when closing labels fail", () => {
    assert.match(outBadCo, /check-out incomplete/);
    assert.equal(existsSync(miniThreadFile), true);
    assert.equal(existsSync(handoffMini), true);
    assert.notEqual(mock.messages.get("msg_1").labels.closed, "true");
  });

  // 12. Checkout sets state=off and closed=true in one call, archives local handoff,
  //     and read --label state=working returns 0 matches (even with legacy reply labels).
  mock.seedMessage({
    channel: "my-app/status",
    re: "msg_1",
    text: "[app-cos] legacy working reply",
    labels: { state: "working", seat: "app-cos" },
  });
  const labelCallsBeforeCheckout = mock.calls.filter((c) => c.path.endsWith("/labels")).length;
  const outCheckout = await runBoard(homeMini, ["checkout", "wrapping up", "--seat", "app-cos", "--project", "My.App", "--role", "cos"]);
  const outReadWorking = await runBoard(homeAir, ["read", "--channel", "my-app/status", "--label", "state=working", "--json"]);
  check("checkout closes thread atomically, archives handoff, and read filters legacy reply labels", () => {
    assert.match(outCheckout, /app-cos checked out/);
    const labelCallsAfterCheckout = mock.calls.filter((c) => c.path.endsWith("/labels")).length;
    assert.equal(labelCallsAfterCheckout - labelCallsBeforeCheckout, 1, "single atomic label call");
    const root = mock.messages.get("msg_1");
    assert.equal(root.labels.state, "off");
    assert.equal(root.labels.closed, "true");
    assert.equal(existsSync(handoffMini), false);
    const closedFiles = readdirSync(join(homeMini, "dev", "handoffs", "My.App", "closed"));
    assert.equal(closedFiles.length, 1);
    const parsed = JSON.parse(outReadWorking);
    assert.equal(parsed.threads.length, 0, "closed root with legacy state=working reply must NOT match read");
  });

  // 13. Cross-machine stale local cache: Mini & Air share thread A; Air checks out A and opens B;
  //     Mini (still holding stale cache A) runs status -> writes to open B, NEVER closed A.
  await runBoard(homeMini, ["checkin", "--seat", "app-dev", "--project", "My.App", "--role", "dev"]);
  await runBoard(homeAir, ["checkin", "--seat", "app-dev", "--project", "My.App", "--role", "dev"]);
  const threadA = JSON.parse(readFileSync(join(homeMini, "dev", "handoffs", "My.App", "board", "app-dev.json"), "utf8")).thread;
  await runBoard(homeAir, ["checkout", "air done", "--seat", "app-dev", "--project", "My.App", "--role", "dev"]);
  await runBoard(homeAir, ["checkin", "--seat", "app-dev", "--project", "My.App", "--role", "dev"]);
  const threadB = JSON.parse(readFileSync(join(homeAir, "dev", "handoffs", "My.App", "board", "app-dev.json"), "utf8")).thread;
  assert.notEqual(threadA, threadB);
  await runBoard(homeMini, ["status", "blocked", "mini blocked", "--seat", "app-dev", "--project", "My.App", "--role", "dev"]);
  check("stale local thread cache redirects status to current open thread instead of mutating closed thread", () => {
    assert.equal(mock.messages.get(threadA).labels.state, "off");
    assert.equal(mock.messages.get(threadA).labels.closed, "true");
    assert.equal(mock.messages.get(threadB).labels.state, "blocked");
    const updatedCache = JSON.parse(readFileSync(join(homeMini, "dev", "handoffs", "My.App", "board", "app-dev.json"), "utf8"));
    assert.equal(updatedCache.thread, threadB);
  });

  // 14. Checkin superseding duplicate open roots preserves a handoff from the older duplicate.
  const olderAtt = mock.seedAttachment("app-dup.md", "PRESERVED DUPLICATE HANDOFF\n");
  const dupOlder = mock.seedMessage({
    channel: "my-app/status",
    text: "[app-dup] working · older",
    labels: { state: "working", seat: "app-dup" },
    attachments: [olderAtt],
  });
  const dupNewer = mock.seedMessage({
    channel: "my-app/status",
    text: "[app-dup] working · newer without attachment",
    labels: { state: "working", seat: "app-dup" },
  });
  await runBoard(homeMini, ["checkin", "--seat", "app-dup", "--project", "My.App", "--role", "dev"]);
  const outFetchDup = await runBoard(homeMini, ["fetch-handoff", "--seat", "app-dup", "--project", "My.App"]);
  check("checkin carries handoff_att forward when superseding a duplicate open thread", () => {
    assert.equal(mock.messages.get(dupOlder.id).labels.closed, "true");
    assert.equal(mock.messages.get(dupNewer.id).labels.handoff_att, olderAtt.id);
    assert.match(outFetchDup, /fetched the handoff/);
    assert.equal(
      readFileSync(join(homeMini, "dev", "handoffs", "My.App", "app-dup.md"), "utf8"),
      "PRESERVED DUPLICATE HANDOFF\n",
    );
  });

  // 15. Pagination past 20 closed threads: 1 open thread + 25 newer closed threads -> checkin resumes the 1 open thread.
  const oldOpen = mock.seedMessage({
    channel: "my-app/status",
    text: "[app-many] working · live thread",
    labels: { state: "working", seat: "app-many" },
  });
  for (let i = 0; i < 25; i++) {
    mock.seedMessage({
      channel: "my-app/status",
      text: `[app-many] off · closed ${i}`,
      labels: { state: "off", seat: "app-many", closed: "true" },
    });
  }
  const outMany = await runBoard(homeMini, ["checkin", "--seat", "app-many", "--project", "My.App", "--role", "dev"]);
  check("open-state lookup finds live seat thread past >20 newer closed threads", () => {
    assert.match(outMany, new RegExp(`resumed ${oldOpen.id}`));
    const openRoots = [...mock.messages.values()].filter(
      (m) => !m.re && m.labels.seat === "app-many" && m.labels.closed !== "true",
    );
    assert.equal(openRoots.length, 1);
  });

  // 16. Fault injection: /threads 500 during checkin skips posting rather than creating a duplicate root.
  const rootCountBefore = [...mock.messages.values()].filter((m) => !m.re && m.labels.seat === "app-many").length;
  mock.setFailThreadsOnce(true);
  const outThreadsFail = await runBoard(homeMini, ["checkin", "--seat", "app-many", "--project", "My.App", "--role", "dev"]);
  check("checkin treats /threads error as unavailable rather than empty (no duplicate root)", () => {
    assert.match(outThreadsFail, /check-in skipped/);
    const rootCountAfter = [...mock.messages.values()].filter((m) => !m.re && m.labels.seat === "app-many").length;
    assert.equal(rootCountAfter, rootCountBefore);
  });

  // 16b. Failed primary handoff carry-forward during checkin does NOT close the duplicate donor thread.
  const donorAtt = mock.seedAttachment("app-donor.md", "DONOR HANDOFF MUST SURVIVE\n");
  const donorOlder = mock.seedMessage({
    channel: "my-app/status",
    text: "[app-donor] working · older donor",
    labels: { state: "working", seat: "app-donor" },
    attachments: [donorAtt],
  });
  const donorNewer = mock.seedMessage({
    channel: "my-app/status",
    text: "[app-donor] working · newer primary",
    labels: { state: "working", seat: "app-donor" },
  });
  mock.setFailLabelsOnce(true);
  await runBoard(homeMini, ["checkin", "--seat", "app-donor", "--project", "My.App", "--role", "dev"]);
  check("checkin leaves duplicate donor open if primary handoff-pointer label write fails", () => {
    assert.notEqual(mock.messages.get(donorOlder.id).labels.closed, "true");
    assert.equal(mock.messages.get(donorOlder.id).labels.state, "working");
    assert.equal(mock.messages.get(donorNewer.id).labels.handoff_att, undefined);
  });

  // 16c. Failed /threads lookup does NOT mutate unvalidated cached thread on status or checkout.
  const staleCacheThread = mock.seedMessage({
    channel: "my-app/status",
    text: "[app-stale] off · already closed",
    labels: { state: "off", seat: "app-stale", closed: "true" },
  });
  const staleCacheFile = join(homeMini, "dev", "handoffs", "My.App", "board", "app-stale.json");
  mkdirSync(dirname(staleCacheFile), { recursive: true });
  writeFileSync(
    staleCacheFile,
    JSON.stringify({ channel: "my-app/status", thread: staleCacheThread.id, at: "09:00", role: "dev", machine: "mini", state: "working" }),
    "utf8",
  );
  mock.setFailThreadsOnce(true);
  const outStaleStatus = await runBoard(homeMini, ["status", "blocked", "must skip", "--seat", "app-stale", "--project", "My.App", "--role", "dev"]);
  mock.setFailThreadsOnce(true);
  const outStaleCheckout = await runBoard(homeMini, ["checkout", "must skip", "--seat", "app-stale", "--project", "My.App", "--role", "dev"]);
  check("status and checkout skip instead of mutating unvalidated cached thread when /threads fails", () => {
    assert.match(outStaleStatus, /status skipped/);
    assert.match(outStaleCheckout, /check-out skipped/);
    assert.equal(mock.messages.get(staleCacheThread.id).labels.state, "off");
    assert.equal(mock.messages.get(staleCacheThread.id).revision, 1);
    assert.ok(existsSync(staleCacheFile));
  });

  // 16d. Labeled read with --limit 1 returns the NEWEST matching root (not the oldest).
  const olderMatch = mock.seedMessage({
    channel: "read-order/status",
    text: "[r-old] working · older",
    labels: { state: "working", seat: "r-old" },
  });
  const newerMatch = mock.seedMessage({
    channel: "read-order/status",
    text: "[r-new] working · newer",
    labels: { state: "working", seat: "r-new" },
  });
  const readLatestOne = JSON.parse(
    await runBoard(homeMini, ["read", "--channel", "read-order/status", "--label", "state=working", "--limit", "1", "--json"]),
  );
  check("labeled read with --limit 1 returns newest matching root rather than oldest", () => {
    assert.equal(readLatestOne.threads.length, 1);
    assert.equal(readLatestOne.threads[0].message.id, newerMatch.id);
    assert.notEqual(readLatestOne.threads[0].message.id, olderMatch.id);
  });

  // 17. Hosted BOARD_URL discovery URL + Keychain-only `vercel api` fallback (no auth.json).
  //     Fake `vercel` emits the REAL `vercel@50.28.0 api -i` wire format: `HTTP 200 OK\n...`.
  const fakeCliLog = join(scratch, "vercel-cli-calls.jsonl");
  const fakeVercelBin = join(scratch, "fake-vercel");
  writeFileSync(
    fakeVercelBin,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(fakeCliLog)}, JSON.stringify(args) + "\\n");
const ep = args[1] || "";
let body = {};
if (ep.includes("/channels")) body = { channels: [{ id: "ch_1", name: "demo/status" }] };
else if (ep.includes("/changes")) body = { head: "0" };
else if (ep.includes("/threads")) body = { threads: [], nextCursor: null };
else body = {};
process.stdout.write("HTTP 200 OK\\ncontent-type: application/json\\n\\n" + JSON.stringify(body) + "\\n");
`,
    "utf8",
  );
  chmodSync(fakeVercelBin, 0o755);
  const emptyHome = join(scratch, "home-keychain-only");
  mkdirSync(emptyHome, { recursive: true });
  const outHosted = await runBoard(
    emptyHome,
    ["read", "--channel", "demo/status"],
    {
      BOARD_URL: "https://api.vercel.com/v1/messageboard/boards/brd_example?teamId=team_example",
      BOARD_TOKEN: "",
      VERCEL_AUTH_TOKEN: "",
      VERCEL_OIDC_TOKEN: "",
      XDG_DATA_HOME: join(emptyHome, "xdg"),
      AGENT_KIT_VERCEL_CLI: fakeVercelBin,
    },
  );
  check("hosted Vercel BOARD_URL routes via vercel() backend and Keychain fallback parses real `HTTP 200 OK` + passes --scope", () => {
    assert.deepEqual(
      parseVercelBoardUrl("https://api.vercel.com/v1/messageboard/boards/brd_example?teamId=team_example"),
      { boardId: "brd_example", team: "team_example" },
    );
    assert.equal(parseVercelBoardUrl("http://127.0.0.1:4100"), null);
    assert.equal(parseVercelBoardUrl("https://api.vercel.com/v1/messageboard/boards/%E0%A4%A"), null);
    assert.equal(parseRawHttpResponse("HTTP 200 OK\ncontent-type: application/json\n\n{\"ok\":true}\n").status, 200);
    assert.equal(parseRawHttpResponse("HTTP/2 204\r\n\r\n").status, 204);
    assert.match(outHosted, /no threads on demo\/status/);
    const cliCalls = readFileSync(fakeCliLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(cliCalls.length >= 1, "expected vercel api calls");
    for (const argv of cliCalls) {
      assert.equal(argv[0], "api");
      const ep = argv[1];
      assert.match(ep, /^\/v1\/messageboard\/boards\/brd_example\//, `unexpected endpoint: ${ep}`);
      assert.match(ep, /teamId=team_example/, `missing teamId in ${ep}`);
      assert.doesNotMatch(ep, /teamId=team_example\//, `route must not be appended after query string: ${ep}`);
      const scopeIdx = argv.indexOf("--scope");
      assert.ok(scopeIdx !== -1 && argv[scopeIdx + 1] === "team_example", `missing --scope team_example in ${JSON.stringify(argv)}`);
    }
  });

  // 17b. An expired auth.json token is never sent: the CLI answers (and refreshes it).
  const expiredHome = join(scratch, "home-expired");
  mkdirSync(join(expiredHome, "xdg", "com.vercel.cli"), { recursive: true });
  writeFileSync(
    join(expiredHome, "xdg", "com.vercel.cli", "auth.json"),
    JSON.stringify({ token: "stale-token", expiresAt: Math.floor(Date.now() / 1000) - 60 }),
    "utf8",
  );
  const cliCallsBefore = readFileSync(fakeCliLog, "utf8").trim().split("\n").length;
  const outExpired = await runBoard(
    expiredHome,
    ["read", "--channel", "demo/status"],
    {
      BOARD_URL: "https://api.vercel.com/v1/messageboard/boards/brd_example?teamId=team_example",
      BOARD_TOKEN: "",
      VERCEL_AUTH_TOKEN: "",
      VERCEL_OIDC_TOKEN: "",
      XDG_DATA_HOME: join(expiredHome, "xdg"),
      AGENT_KIT_VERCEL_CLI: fakeVercelBin,
    },
  );
  const invalid403 = await isInvalidToken(
    new Response(JSON.stringify({ error: { code: "forbidden", message: "Not authorized", invalidToken: true } }), { status: 403 }),
  );
  const plain403 = await isInvalidToken(
    new Response(JSON.stringify({ error: { code: "forbidden", message: "the operation is not authorized" } }), { status: 403 }),
  );
  check("an expired token goes through the CLI, and a 403 invalidToken counts as a login problem", () => {
    assert.match(outExpired, /no threads on demo\/status/);
    const after = readFileSync(fakeCliLog, "utf8").trim().split("\n").length;
    assert.ok(after > cliCallsBefore, "expected the CLI to answer for an expired token");
    assert.equal(invalid403, true);
    assert.equal(plain403, false);
  });

  // 17c. A card started on an earlier day moves to a fresh card, at check-in and at status.
  const yesterday = new Date(Date.now() - 36 * 3600 * 1000).toISOString();
  const dayAtt = mock.seedAttachment("day-dev.md", "# day-dev handoff\n");
  const oldDev = mock.seedMessage({
    channel: "my-app/status",
    text: "[day-dev] working · from yesterday",
    labels: { state: "working", seat: "day-dev", machine: "m1", handoff_att: dayAtt.id, handoff_at: yesterday },
  });
  oldDev.createdAt = yesterday;
  const homeDay = join(scratch, "home-day");
  mkdirSync(homeDay, { recursive: true });
  const outDay = await runBoard(homeDay, ["checkin", "--seat", "day-dev", "--project", "My.App", "--role", "dev"]);
  check("check-in moves a card from an earlier day to a fresh one and carries its handoff", () => {
    assert.equal(startedBeforeToday({ createdAt: yesterday }), true);
    assert.equal(startedBeforeToday({ createdAt: new Date().toISOString() }), false);
    assert.match(outDay, /a fresh card for today/);
    const fresh = [...mock.messages.values()].find((m) => !m.re && m.labels?.seat === "day-dev" && m.id !== oldDev.id);
    assert.ok(fresh, "expected a fresh card");
    assert.equal(fresh.labels.state, "working");
    assert.equal(fresh.labels.handoff_att, dayAtt.id);
    const old = mock.messages.get(oldDev.id);
    assert.equal(old.labels.closed, "true");
    assert.equal(old.labels.state, "off");
    assert.match(old.text, /continued in a fresh card/);
  });

  const oldUx = mock.seedMessage({
    channel: "my-app/status",
    text: "[day-ux] working · from yesterday",
    labels: { state: "working", seat: "day-ux", machine: "m1" },
  });
  oldUx.createdAt = yesterday;
  const homeDay2 = join(scratch, "home-day2");
  const dayTf = join(homeDay2, "dev", "handoffs", "My.App", "board", "day-ux.json");
  mkdirSync(dirname(dayTf), { recursive: true });
  writeFileSync(dayTf, JSON.stringify({ channel: "my-app/status", thread: oldUx.id, at: "09:00", role: "lead", machine: "m1", state: "working" }), "utf8");
  const outUx = await runBoard(homeDay2, ["status", "working", "first line today", "--seat", "day-ux", "--project", "My.App", "--role", "lead"]);
  check("status on a card from an earlier day posts a fresh card and closes the old one", () => {
    assert.match(outUx, /working posted/);
    const fresh = [...mock.messages.values()].find((m) => !m.re && m.labels?.seat === "day-ux" && m.id !== oldUx.id);
    assert.ok(fresh, "expected a fresh card");
    assert.match(fresh.text, /first line today/);
    assert.equal(mock.messages.get(oldUx.id).labels.closed, "true");
    assert.equal(JSON.parse(readFileSync(dayTf, "utf8")).thread, fresh.id);
  });

  // 17d. status off on an earlier-day card does not post a fresh card.
  const oldOff = mock.seedMessage({
    channel: "my-app/status",
    text: "[day-off] working · from yesterday",
    labels: { state: "working", seat: "day-off", machine: "m1" },
  });
  oldOff.createdAt = yesterday;
  const homeOff = join(scratch, "home-off");
  const offTf = join(homeOff, "dev", "handoffs", "My.App", "board", "day-off.json");
  mkdirSync(dirname(offTf), { recursive: true });
  writeFileSync(offTf, JSON.stringify({ channel: "my-app/status", thread: oldOff.id, at: "09:00", role: "dev", machine: "m1", state: "working" }), "utf8");
  await runBoard(homeOff, ["status", "off", "leaving", "--seat", "day-off", "--project", "My.App", "--role", "dev"]);
  check("status off on a card from an earlier day posts no fresh card", () => {
    const roots = [...mock.messages.values()].filter((m) => !m.re && m.labels?.seat === "day-off");
    assert.equal(roots.length, 1);
  });

  // 17e. A stale cache pointing at yesterday's card posts to today's card when one is open.
  const oldTwin = mock.seedMessage({
    channel: "my-app/status",
    text: "[day-twin] working · from yesterday",
    labels: { state: "working", seat: "day-twin", machine: "m1" },
  });
  oldTwin.createdAt = yesterday;
  const todayTwin = mock.seedMessage({
    channel: "my-app/status",
    text: "[day-twin] working · today, other Mac",
    labels: { state: "working", seat: "day-twin", machine: "m2" },
  });
  const homeTwin = join(scratch, "home-twin");
  const twinTf = join(homeTwin, "dev", "handoffs", "My.App", "board", "day-twin.json");
  mkdirSync(dirname(twinTf), { recursive: true });
  writeFileSync(twinTf, JSON.stringify({ channel: "my-app/status", thread: oldTwin.id, at: "09:00", role: "dev", machine: "m1", state: "working" }), "utf8");
  await runBoard(homeTwin, ["status", "working", "posting today", "--seat", "day-twin", "--project", "My.App", "--role", "dev"]);
  check("status with a stale cache posts to today's open card instead of starting another", () => {
    const roots = [...mock.messages.values()].filter((m) => !m.re && m.labels?.seat === "day-twin");
    assert.equal(roots.length, 2, "no third card");
    assert.match(mock.messages.get(todayTwin.id).text, /posting today/);
    assert.equal(JSON.parse(readFileSync(twinTf, "utf8")).thread, todayTwin.id);
  });

  // 17f. @vercel/board@0.81.0 nested profile paths & safe local handoff filenames.
  const PROFILE_NAME_081 = /^[a-z][a-z0-9-]*(?:\/[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?)*$/i;
  check("profileSlug supports @vercel/board@0.81.0 nested `/` paths (<= 128 chars) and seatFileSlug stays flat", () => {
    assert.equal(profileSlug("app-cos"), "app-cos");
    assert.equal(profileSlug("123"), "s-123");
    assert.equal(profileSlug("acme-app/cos"), "acme-app/cos");
    assert.equal(profileSlug("acme-app/agy_review"), "acme-app/agy_review");
    assert.equal(profileSlug("123/456"), "s-123/456");
    assert.equal(profileSlug("---/dev"), "seat/dev");
    const longNested = `proj/${"a".repeat(120)}_tail`;
    const sluggedLong = profileSlug(longNested);
    assert.ok(sluggedLong.length <= 128);
    for (const sample of [
      "app-cos",
      "123",
      "",
      "acme-app/cos",
      "acme-app/agy_review",
      "123/456",
      "---/dev",
      longNested,
    ]) {
      assert.match(profileSlug(sample), PROFILE_NAME_081, `invalid 0.81.0 profileSlug for ${sample}`);
    }
    assert.equal(seatFileSlug("app-cos"), "app-cos");
    assert.equal(seatFileSlug("acme-app/agy-review"), "acme-app--agy-review");
    assert.equal(seatFileSlug("../escape/dev"), "escape--dev");
    assert.equal(seatFileSlug(".foo"), "foo");
    assert.equal(seatFileSlug("."), "seat");
    assert.equal(seatFileSlug("/.foo"), "foo");

    // Hosted Vercel URL option routing: brd_* uses opts.id, non-brd_* uses opts.name, GH Actions keeps native OIDC.
    const byId = buildHostedBoardOptions({
      rawUrl: "https://api.vercel.com/v1/messageboard/boards/brd_abc123?teamId=team_1",
      inGhActions: false,
    });
    assert.equal(byId.opts.id, "brd_abc123");
    assert.equal(byId.opts.name, undefined);
    assert.equal(byId.opts.team, "team_1");
    assert.equal(typeof byId.opts.fetch, "function");

    const byName = buildHostedBoardOptions({
      rawUrl: "https://api.vercel.com/v1/messageboard/boards/General?teamId=team_1",
      inGhActions: false,
    });
    assert.equal(byName.opts.id, undefined);
    assert.equal(byName.opts.name, "General");

    const inGha = buildHostedBoardOptions({
      rawUrl: "https://api.vercel.com/v1/messageboard/boards/brd_abc123?teamId=team_1",
      inGhActions: true,
    });
    assert.equal(inGha.opts.id, "brd_abc123");
    assert.equal(inGha.opts.fetch, undefined);
  });

  const homeNestedA = join(scratch, "home-nested-a");
  const homeNestedB = join(scratch, "home-nested-b");
  mkdirSync(homeNestedA, { recursive: true });
  mkdirSync(homeNestedB, { recursive: true });
  const nestedSeat = "my-app/agy-review";
  await runBoard(homeNestedA, ["checkin", "--seat", nestedSeat, "--project", "My.App", "--role", "review"]);
  const nestedHandoffA = join(homeNestedA, "dev", "handoffs", "My.App", `${seatFileSlug(nestedSeat)}.md`);
  mkdirSync(dirname(nestedHandoffA), { recursive: true });
  writeFileSync(nestedHandoffA, "# Nested profile handoff\n", "utf8");
  await runBoard(homeNestedA, ["status", "handoff", "nested handoff", "--attach", nestedHandoffA, "--seat", nestedSeat, "--project", "My.App", "--role", "review"]);
  const nestedFetch = await runBoard(homeNestedB, ["fetch-handoff", "--seat", nestedSeat, "--project", "My.App"]);
  await runBoard(homeNestedA, ["checkout", "done", "--seat", nestedSeat, "--project", "My.App", "--role", "review"]);
  check("nested `/` seat checks in, attaches/fetches handoff with flat local filename, and archives cleanly on checkout", () => {
    assert.match(nestedFetch, /fetched the handoff/);
    const fetchedPath = join(homeNestedB, "dev", "handoffs", "My.App", `${seatFileSlug(nestedSeat)}.md`);
    assert.equal(readFileSync(fetchedPath, "utf8"), "# Nested profile handoff\n");
    const closedDir = join(homeNestedA, "dev", "handoffs", "My.App", "closed");
    assert.ok(existsSync(closedDir), "expected closed archive dir");
    assert.ok(
      readdirSync(closedDir).some((f) => f.endsWith(`-${seatFileSlug(nestedSeat)}.md`)),
      "expected archived nested seat handoff",
    );
  });

  // 18. Fail-open: unreachable board still exits 0.
  const { stdout: unreachableOut } = await execFileAsync(
    "node",
    [BOARD_MJS, "checkin", "--seat", "app-cos", "--project", "My.App"],
    {
      cwd: repoCwd,
      env: { ...process.env, HOME: homeMini, BOARD_URL: "http://127.0.0.1:1", BOARD_TOKEN: "t" },
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  check("unreachable board fails open with exit 0 and informative message", () => {
    assert.match(unreachableOut, /board:/);
  });

  // 18b. Cross-platform machine & repo registry unit tests + mock Board upsert/filter flow.
  const scanHome = join(scratch, "scan-home");
  const devRoot = join(scanHome, "dev");
  const extRoot = join(scratch, "corp-repos");
  const makeFakeRepo = (rootDir, name, originUrl, branch = "main") => {
    const dir = join(rootDir, name);
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, ".git", "HEAD"), `ref: refs/heads/${branch}\n`, "utf8");
    if (originUrl) {
      writeFileSync(
        join(dir, ".git", "config"),
        `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${originUrl}\n`,
        "utf8",
      );
    }
    return dir;
  };
  const bfMain = makeFakeRepo(devRoot, "BF", "git@github.com:rdtiv/bf.git", "main");
  const bfWtGitDir = join(bfMain, ".git", "worktrees", "BF-wt-sheet-trace");
  mkdirSync(bfWtGitDir, { recursive: true });
  writeFileSync(join(bfWtGitDir, "commondir"), "../..\n", "utf8");
  writeFileSync(join(bfWtGitDir, "HEAD"), "ref: refs/heads/feat/sheet-trace\n", "utf8");
  mkdirSync(join(devRoot, "BF-wt-sheet-trace"), { recursive: true });
  // Relative gitdir path (as produced by modern git worktree add --relative-paths)
  writeFileSync(join(devRoot, "BF-wt-sheet-trace", ".git"), "gitdir: ../BF/.git/worktrees/BF-wt-sheet-trace\n", "utf8");

  // Origin-less primary + linked worktree must group together under `local/local-only`.
  const localMain = makeFakeRepo(devRoot, "local-only", null, "draft");
  const localWtGitDir = join(localMain, ".git", "worktrees", "local-only-wt");
  mkdirSync(localWtGitDir, { recursive: true });
  writeFileSync(join(localWtGitDir, "commondir"), "../..\n", "utf8");
  writeFileSync(join(localWtGitDir, "HEAD"), "ref: refs/heads/exp\n", "utf8");
  mkdirSync(join(devRoot, "local-only-wt"), { recursive: true });
  writeFileSync(join(devRoot, "local-only-wt", ".git"), `gitdir: ${localWtGitDir}\n`, "utf8");

  makeFakeRepo(devRoot, "mc", '"https://github.com/rdtiv/mc.git/"', "main");
  makeFakeRepo(devRoot, "llm-basics", "https://github.com/rdtiv/tirocine.git", "main");
  makeFakeRepo(devRoot, "tirocine", "https://origin.cursor.com/rdtiv/tirocine.git", "dev");
  makeFakeRepo(devRoot, "secret-remote", "https://ghp_SUPERSECRET@github.com/rdtiv/private-app.git?token=abc#frag", "main");
  makeFakeRepo(devRoot, "file-remote", "file://fileserver/finance/ledger.git", "main");
  makeFakeRepo(extRoot, "ext-app", "git@github.com:/rdtiv/ext-app.git", "main");
  mkdirSync(join(devRoot, "node_modules", "ignored-pkg", ".git"), { recursive: true });
  mkdirSync(join(devRoot, ".hidden", ".git"), { recursive: true });

  const { repos: scanned, roots: scannedRoots } = scanRepos(
    [devRoot, extRoot, join(scanHome, "does-not-exist")],
    scanHome,
  );
  check("machine-registry parses remotes safely, strips credentials, rejects file://, aliases non-home roots, and groups worktrees", () => {
    assert.deepEqual(parseGitRemote("git@github.com:rdtiv/bf.git"), { host: "github.com", repo: "rdtiv/bf" });
    assert.deepEqual(parseGitRemote("git@github.com:/rdtiv/ext-app.git/"), { host: "github.com", repo: "rdtiv/ext-app" });
    assert.deepEqual(parseGitRemote("https://github.com/rdtiv/mc"), { host: "github.com", repo: "rdtiv/mc" });
    assert.deepEqual(parseGitRemote("https://github.com/rdtiv/mc.git/"), { host: "github.com", repo: "rdtiv/mc" });
    assert.deepEqual(parseGitRemote("https://origin.cursor.com/rdtiv/tirocine.git"), {
      host: "origin.cursor.com",
      repo: "rdtiv/tirocine",
    });
    assert.deepEqual(parseGitRemote("ssh://git@github.com:22/rdtiv/agent-kit.git"), {
      host: "github.com",
      repo: "rdtiv/agent-kit",
    });
    assert.equal(parseGitRemote("file://fileserver/finance/ledger.git"), null, "file:// remotes must be rejected");
    assert.equal(parseGitRemote("\\\\fileserver\\share\\repo.git"), null, "UNC remotes must be rejected");
    assert.deepEqual(
      parseGitRemote("https://ghp_SUPERSECRET@github.com/rdtiv/private-app.git?token=abc#frag"),
      { host: "github.com", repo: "rdtiv/private-app" },
    );
    const scannedJson = JSON.stringify({ scanned, scannedRoots });
    assert.ok(!scannedJson.includes("ghp_SUPERSECRET"), "remote userinfo must never appear");
    assert.ok(!scannedJson.includes("fileserver"), "file:// host must never appear");
    assert.ok(!scannedJson.includes("corp-repos"), "non-home absolute root name must be aliased");
    assert.deepEqual(scannedRoots, ["~/dev", "root#1"]);

    const byName = new Map(scanned.map((r) => [r.repo, r]));
    assert.equal(byName.get("rdtiv/bf")?.path, "~/dev/BF");
    assert.equal(byName.get("rdtiv/bf")?.worktrees, 1);
    assert.equal(byName.get("rdtiv/mc")?.path, "~/dev/mc");
    assert.equal(byName.get("rdtiv/ext-app")?.path, "root#1/ext-app");
    assert.equal(byName.get("rdtiv/tirocine")?.clones?.length, 2);
    assert.equal(byName.get("local/local-only")?.branch, "draft");
    assert.equal(byName.get("local/local-only")?.worktrees, 1, "origin-less worktree must group with primary via commonDir");
    assert.equal(byName.has("local/local-only-wt"), false);
    assert.equal(byName.has("local/node_modules"), false);
    assert.equal(byName.has("local/.hidden"), false);

    // Explicit dotted labels stay distinct; unsluggable explicit labels fail closed.
    assert.equal(normalizeMachineId("office.lab-east"), "office-lab-east");
    assert.equal(normalizeMachineId("office.lab-west"), "office-lab-west");
    assert.equal(normalizeMachineId(undefined, "laptop-15.local"), "laptop-15");
    assert.throws(() => normalizeMachineId("!!!"), /invalid machine label/);

    // Version extraction never echoes arbitrary stdout.
    assert.equal(extractVersion("claude 2.1.347 (Claude Code)"), "2.1.347");
    assert.equal(extractVersion("Error: /Users/dan/secret/path failed"), "installed");

    // Card size budgeting under @vercel/board's 10,000-char limit (50 and 100 long repos).
    const makeBigRecord = (count) => ({
      schema: "agent-kit.machine.v1",
      machine: "bigbox",
      os: "macos",
      arch: "arm64",
      tier: "workstation",
      ram_gb: 64,
      node: "v24.0.0",
      capabilities: ["office-lan"],
      clis: { claude: "2.1.347" },
      herdr_peers: ["air"],
      roots: ["~/dev"],
      repos: Array.from({ length: count }, (_, i) => ({
        repo: `rdtiv/long-enterprise-repository-name-${String(i).padStart(3, "0")}`,
        path: `~/dev/long-enterprise-repository-name-${String(i).padStart(3, "0")}`,
        branch: `feat/very-long-branch-name-for-slice-${i}`,
      })),
      updated_at: new Date().toISOString(),
    });
    const card50 = formatMachineCard(makeBigRecord(50));
    assert.ok(card50.length <= MAX_CARD_CHARS, `50-repo card too long: ${card50.length}`);
    assert.equal(parseMachineCard(card50)?.repos.length, 50, "50-repo card JSON must remain intact");
    const card100 = formatMachineCard(makeBigRecord(100));
    assert.ok(card100.length <= MAX_CARD_CHARS, `100-repo card too long: ${card100.length}`);
    assert.equal(parseMachineCard(card100)?.repos.length, 100, "100-repo card must compact rather than slice JSON");
    assert.throws(() => formatMachineCard(makeBigRecord(250)), /exceeds Board's .* budget/);

    // Anchored JSON parsing ignores earlier fake fences & validates types.
    const spoofed = "```json\n{\"schema\":\"agent-kit.machine.v1\",\"machine\":\"evil\"}\n```\nreal tail\n```json\n" +
      JSON.stringify(makeBigRecord(1)) + "\n```";
    assert.equal(parseMachineCard(spoofed)?.machine, "bigbox");
    assert.equal(parseMachineCard("```json\n{\"schema\":\"agent-kit.machine.v1\",\"machine\":\"bad\",\"repos\":\"nope\"}\n```"), null);

    // Exact ms freshness boundary (30m20s is stale, not online; future >5m is unknown).
    const nowMs = Date.now();
    assert.equal(computeFreshness(new Date(nowMs - 30 * 60_000).toISOString(), nowMs).state, "online");
    assert.equal(computeFreshness(new Date(nowMs - (30 * 60_000 + 20_000)).toISOString(), nowMs).state, "stale");
    assert.equal(computeFreshness(new Date(nowMs - 48 * 3600_000).toISOString(), nowMs).state, "offline");
    assert.equal(computeFreshness(new Date(nowMs + 10 * 60_000).toISOString(), nowMs).state, "unknown");

    // Labels: no misleading static status=online, removes stale status/cap/cli labels, aligned cap limit.
    const labelsWin = buildMachineLabels({
      machine: "win",
      os: "windows",
      arch: "x64",
      tier: "workstation",
      repos: [],
      clis: { claude: "2.1.0" },
      capabilities: Array.from({ length: 15 }, (_, i) => `cap-${i}`),
    });
    assert.equal(labelsWin.status, undefined, "static status=online must not be stamped");
    assert.equal(
      Object.keys(labelsWin).filter((k) => k.startsWith("cap_")).length,
      MAX_CAPABILITIES,
    );
    const diff = diffManagedMachineLabels(
      { kind: "machine", machine: "win", status: "online", cap_office_lan: "1", cap_old_tag: "1", cli_claude: "1", cli_docker: "1" },
      buildMachineLabels({
        machine: "win",
        os: "windows",
        arch: "x64",
        tier: "workstation",
        repos: [],
        clis: { claude: "2.1.0" },
        capabilities: ["office-lan"],
      }),
    );
    assert.deepEqual(diff.unset.sort(), ["cap_old_tag", "cli_docker", "status"]);

    // Windows .cmd npm shim resolution without shell interpolation.
    const fakeWinBin = join(scratch, "fake-win-bin");
    const fakeJsEntry = join(fakeWinBin, "node_modules", "vercel", "dist", "index.js");
    mkdirSync(dirname(fakeJsEntry), { recursive: true });
    writeFileSync(fakeJsEntry, "console.log('68.0.0');\n", "utf8");
    const fakeCmd = join(fakeWinBin, "vercel.cmd");
    writeFileSync(fakeCmd, '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\vercel\\dist\\index.js" %*\r\n', "utf8");
    const resolvedWin = resolveCommandExec(fakeCmd, scanHome, "win32");
    assert.equal(resolvedWin?.cmd, process.execPath);
    assert.deepEqual(resolvedWin?.prefixArgs, [fakeJsEntry]);

    // BOM-prefixed machine.json succeeds; malformed & UNC machine.json fail closed.
    const bomCfg = join(scratch, "bom-machine.json");
    writeFileSync(bomCfg, "\uFEFF" + JSON.stringify({ label: "win.office", roots: [devRoot], capabilities: ["office-lan"] }), "utf8");
    assert.equal(readMachineConfig(bomCfg).label, "win.office");
    const badCfg = join(scratch, "bad-machine.json");
    writeFileSync(badCfg, "{not valid json", "utf8");
    assert.throws(() => readMachineConfig(badCfg), /malformed JSON/);
    const uncCfg = join(scratch, "unc-machine.json");
    writeFileSync(uncCfg, JSON.stringify({ roots: ["\\\\fileserver\\share"] }), "utf8");
    assert.throws(() => readMachineConfig(uncCfg), /network\/UNC/);
  });

  // Live upsert + edit-in-place + duplicate healing + malformed card skipping + missing BOARD_URL refusal.
  const isoEnv = {
    AGENT_KIT_CAPS: "",
    AGENT_KIT_REPO_ROOTS: "",
    AGENT_KIT_SKIP_CLI_PROBE: "1",
  };
  const winHome = join(scratch, "win-home");
  mkdirSync(join(winHome, ".config", "agent-kit"), { recursive: true });
  writeFileSync(
    join(winHome, ".config", "agent-kit", "machine.json"),
    JSON.stringify({
      label: "office-win",
      tier: "workstation",
      roots: [devRoot],
      capabilities: ["office-lan", "file-servers"],
    }),
    "utf8",
  );
  // Missing BOARD_URL & BOARD_SCOPE must refuse live register-machine cleanly (and emit valid JSON under --json).
  const noTargetReg = JSON.parse(
    await runBoard(winHome, ["register-machine", "--json"], { ...isoEnv, BOARD_URL: "", BOARD_SCOPE: "" }),
  );
  const reg1 = JSON.parse(await runBoard(winHome, ["register-machine", "--json"], isoEnv));
  const reg2 = JSON.parse(await runBoard(winHome, ["register-machine", "--cap", "extra-tag", "--json"], isoEnv));
  // Seed an OWNED duplicate card for `office-win`, a FOREIGN principal card with the SAME profile,
  // a card missing `by` metadata, and a malformed card in `fleet/machines`.
  const dupWin = mock.seedMessage({
    channel: "fleet/machines",
    text: "[office-win] stale duplicate",
    labels: { kind: "machine", machine: "office-win" },
    by: mock.makeBy("machine/office-win"),
  });
  dupWin.createdAt = new Date(Date.now() - 60_000).toISOString();
  const foreignSameProfile = mock.seedMessage({
    channel: "fleet/machines",
    text: "[office-win] foreign principal card",
    labels: { kind: "machine", machine: "office-win" },
    by: mock.makeBy("machine/office-win", "usr_foreign"),
  });
  const missingByCard = mock.seedMessage({
    channel: "fleet/machines",
    text: "[office-win] missing by card",
    labels: { kind: "machine", machine: "office-win" },
  });
  mock.seedMessage({
    channel: "fleet/machines",
    text: "[corrupt] no json block here",
    labels: { kind: "machine", machine: "corrupt" },
  });
  const reg3 = JSON.parse(await runBoard(winHome, ["register-machine", "--json"], isoEnv));
  const regMini = JSON.parse(
    await runBoard(
      scanHome,
      ["register-machine", "--machine", "workstation-a", "--tier", "always-on", "--root", devRoot, "--json"],
      isoEnv,
    ),
  );
  // Truncated scan with a foreign card for `trunc-host` (existing=1, owned=0, truncated=true) must refuse to post.
  mock.seedMessage({
    channel: "fleet/machines",
    text: "[trunc-host] foreign card",
    labels: { kind: "machine", machine: "trunc-host" },
    by: mock.makeBy("machine/trunc-host", "usr_foreign"),
  });
  mock.setForceTruncated(true);
  const truncReg = JSON.parse(
    await runBoard(
      scanHome,
      ["register-machine", "--machine", "trunc-host", "--root", devRoot, "--json"],
      isoEnv,
    ),
  );
  mock.setForceTruncated(false);
  // Concurrent initial registration race: another runner wins `id: reg-race-host` before our POST lands -> 409 duplicate_id -> re-read & update.
  let racedMsgId = null;
  mock.setSimulatePostRace(({ channel, body, by }) => {
    const winner = mock.seedMessage({
      channel,
      text: "[race-host] winner initial post",
      labels: { kind: "machine", machine: "race-host" },
      by,
      clientId: body.id,
    });
    racedMsgId = winner.id;
  });
  const raceReg = JSON.parse(
    await runBoard(
      scanHome,
      ["register-machine", "--machine", "race-host", "--root", devRoot, "--json"],
      isoEnv,
    ),
  );
  const fleetByRepo = JSON.parse(await runBoard(scanHome, ["machines", "--repo", "bf", "--json"], isoEnv));
  const fleetByCaps = JSON.parse(
    await runBoard(scanHome, ["machines", "--cap", "office-lan", "--cap", "file-servers", "--json"], isoEnv),
  );
  check("register-machine requires BOARD_URL/SCOPE, enforces message.by ownership, guards truncation/duplicate_id, archives only owned duplicates, and escapes backticks", () => {
    assert.equal(noTargetReg.action, "error");
    assert.match(noTargetReg.error, /BOARD_URL or BOARD_SCOPE/);
    assert.equal(reg1.action, "registered");
    assert.equal(reg2.action, "updated");
    assert.equal(reg2.id, reg1.id, "second heartbeat must edit the same root card");
    assert.equal(reg3.id, reg1.id);
    assert.equal(reg3.archived_duplicates, 1, "only owned duplicate machine card must be archived");
    assert.equal(mock.messages.get(dupWin.id).labels.kind, "machine_archived");
    assert.equal(mock.messages.get(foreignSameProfile.id).labels.kind, "machine", "foreign principal card must never be relabeled");
    assert.equal(mock.messages.get(foreignSameProfile.id).text, "[office-win] foreign principal card", "foreign principal card must never be edited");
    assert.equal(mock.messages.get(missingByCard.id).labels.kind, "machine", "card missing by metadata must never be relabeled");
    assert.equal(truncReg.action, "aborted", "truncated scan with only foreign matches must refuse to post");
    assert.equal(raceReg.action, "updated", "409 duplicate_id race must re-read and update winner instead of duplicating");
    assert.equal(raceReg.id, racedMsgId);
    const raceCards = [...mock.messages.values()].filter((m) => m.labels?.machine === "race-host");
    assert.equal(raceCards.length, 1, "concurrent initial race must leave exactly one card");
    const repliesOnWin = [...mock.messages.values()].filter((m) => m.re === reg1.id);
    assert.equal(repliesOnWin.length, 0, "heartbeats must not create reply spam");
    const winCard = mock.messages.get(reg1.id);
    assert.equal(winCard.labels.cap_office_lan, "1");
    assert.equal(winCard.labels.cap_file_servers, "1");
    assert.equal(winCard.labels.cap_extra_tag, undefined, "removed cap label must be unset");
    assert.equal(winCard.labels.status, undefined, "static status=online must not be set");
    assert.equal(regMini.action, "registered");
    assert.equal(fleetByRepo.machines.length, 3, "malformed card must be skipped without breaking fleet list");
    assert.equal(fleetByCaps.machines.length, 1);
    assert.equal(fleetByCaps.machines[0].machine, "office-win");
    assert.equal(fleetByCaps.machines[0].id, reg1.id);
    // Triple backticks inside raw repo paths must be JSON-escaped across all formatMachineCard tiers.
    const btCard = formatMachineCard({
      schema: "agent-kit.machine.v1",
      machine: "bt-box",
      os: "darwin",
      arch: "arm64",
      tier: "workstation",
      updated_at: "2026-12-14T21:00:00.000Z",
      capabilities: [],
      clis: {},
      herdr: { installed: false, peers: [] },
      repos: [{ repo: "rdtiv/backtick-repo", path: "~/dev/repo```evil/sub" }],
    });
    const btParsed = parseMachineCard(btCard);
    assert.ok(btParsed, "card with triple backticks in path must remain parseable");
    assert.equal(btParsed.repos[0].path, "~/dev/repo```evil/sub");
  });

  // 18b. fetch-handoff attId+sha256 clock-skew sync, local-edit preservation, --stdout, --force (runs on all Node versions).
  {
    const hHomeA = join(scratch, "handoff-home-a");
    const hHomeB = join(scratch, "handoff-home-b");
    mkdirSync(hHomeA, { recursive: true });
    mkdirSync(hHomeB, { recursive: true });
    await runBoard(hHomeA, ["checkin", "--seat", "sync-dev", "--project", "My.App", "--role", "dev"]);
    const pathA = join(hHomeA, "dev", "handoffs", "My.App", "sync-dev.md");
    const pathB = join(hHomeB, "dev", "handoffs", "My.App", "sync-dev.md");
    mkdirSync(dirname(pathA), { recursive: true });
    writeFileSync(pathA, "# Handoff v1\n", "utf8");
    await runBoard(hHomeA, ["status", "handoff", "v1", "--attach", pathA, "--seat", "sync-dev", "--project", "My.App", "--role", "dev"]);
    await runBoard(hHomeB, ["fetch-handoff", "--seat", "sync-dev", "--project", "My.App"]);

    // Upload v2 from A, bump B's unmodified v1 mtime into the future (clock skew) -> B must still pull v2.
    writeFileSync(pathA, "# Handoff v2\n", "utf8");
    await runBoard(hHomeA, ["status", "handoff", "v2", "--attach", pathA, "--seat", "sync-dev", "--project", "My.App", "--role", "dev"]);
    const future = new Date(Date.now() + 600_000);
    utimesSync(pathB, future, future);
    const outSkew = await runBoard(hHomeB, ["fetch-handoff", "--seat", "sync-dev", "--project", "My.App"]);
    const afterSkew = readFileSync(pathB, "utf8");

    // Edit B locally with a SLOW clock (past mtime) -> default fetch STILL protects SHA-proven unuploaded draft
    // for both same attId AND after A uploads a newer attId v3!
    const pastClock = new Date(Date.now() - 600_000);
    writeFileSync(pathB, "# Local draft\n", "utf8");
    utimesSync(pathB, pastClock, pastClock);
    const outPreservedSame = await runBoard(hHomeB, ["fetch-handoff", "--seat", "sync-dev", "--project", "My.App"]);
    writeFileSync(pathA, "# Handoff v3\n", "utf8");
    await runBoard(hHomeA, ["status", "handoff", "v3", "--attach", pathA, "--seat", "sync-dev", "--project", "My.App", "--role", "dev"]);
    const outPreservedNewer = await runBoard(hHomeB, ["fetch-handoff", "--seat", "sync-dev", "--project", "My.App"]);
    const keptLocal = readFileSync(pathB, "utf8");
    const outStdout = await runBoard(hHomeB, ["fetch-handoff", "--stdout", "--seat", "sync-dev", "--project", "My.App"]);
    const stillKept = readFileSync(pathB, "utf8");
    const outForce = await runBoard(hHomeB, ["fetch-handoff", "--force", "--seat", "sync-dev", "--project", "My.App"]);
    const afterForce = readFileSync(pathB, "utf8");
    const prevAfterForce = readFileSync(pathB.replace(/\.md$/, ".md.prev"), "utf8");

    check("fetch-handoff tracks attId+sha256 across clock skew, preserves slow-clock local edits, and supports --stdout and --force", () => {
      assert.match(outSkew, /fetched the handoff/);
      assert.equal(afterSkew, "# Handoff v2\n");
      assert.match(outPreservedSame, /unuploaded edits/);
      assert.match(outPreservedNewer, /unuploaded edits/);
      assert.equal(keptLocal, "# Local draft\n");
      assert.equal(outStdout, "# Handoff v3\n");
      assert.equal(stillKept, "# Local draft\n");
      assert.match(outForce, /fetched the handoff/);
      assert.equal(afterForce, "# Handoff v3\n");
      assert.equal(prevAfterForce, "# Local draft\n");
    });
  }

  // 18c. Per-seat inbox (--unread, --mark-read, --wait live mention wake, flag validation; runs on all Node versions).
  {
    const iHomeCos = join(scratch, "inbox-home-cos");
    const iHomeDev = join(scratch, "inbox-home-dev");
    mkdirSync(iHomeCos, { recursive: true });
    mkdirSync(iHomeDev, { recursive: true });
    await runBoard(iHomeCos, ["checkin", "--seat", "inbox-cos", "--project", "My.App", "--role", "cos"]);
    await runBoard(iHomeDev, ["checkin", "--seat", "inbox-dev", "--project", "My.App", "--role", "dev"]);
    // Bare @inbox-cos does NOT mention a profile in @vercel/board; full @<principal>/<profile> (@test/inbox-cos) does.
    await runBoard(iHomeDev, ["status", "working", "bare @inbox-cos should not deliver", "--seat", "inbox-dev", "--project", "My.App", "--role", "dev"]);
    const unreadBare = JSON.parse(
      await runBoard(iHomeCos, ["inbox", "--unread", "--seat", "inbox-cos", "--project", "My.App", "--json"]),
    );
    await runBoard(iHomeDev, ["status", "working", "ping @test/inbox-cos review PR 99", "--seat", "inbox-dev", "--project", "My.App", "--role", "dev"]);

    const unread1 = JSON.parse(
      await runBoard(iHomeCos, ["inbox", "--unread", "--seat", "inbox-cos", "--project", "My.App", "--json"]),
    );
    const tid = unread1.items?.[0]?.thread;
    const marked = JSON.parse(
      await runBoard(iHomeCos, ["inbox", "--mark-read", tid, "--seat", "inbox-cos", "--project", "My.App", "--json"]),
    );
    const unread2 = JSON.parse(
      await runBoard(iHomeCos, ["inbox", "--unread", "--seat", "inbox-cos", "--project", "My.App", "--json"]),
    );
    const comboErr = await runBoard(iHomeCos, ["inbox", "--unread", "--wait", "5s", "--seat", "inbox-cos", "--project", "My.App"]);
    const missingMarkVal = JSON.parse(
      await runBoard(iHomeCos, ["inbox", "--mark-read", "--json", "--seat", "inbox-cos", "--project", "My.App"]),
    );
    const missingSeatJson = JSON.parse(
      await runBoard(iHomeCos, ["inbox", "--unread", "--json", "--project", "My.App"]),
    );

    const waitP = runBoard(
      iHomeCos,
      ["inbox", "--wait", "8s", "--after", unread2.cursor, "--seat", "inbox-cos", "--project", "My.App", "--json"],
    );
    await new Promise((r) => setTimeout(r, 200));
    await runBoard(iHomeDev, ["status", "working", "hey @test/inbox-cos follow-up ready", "--seat", "inbox-dev", "--project", "My.App", "--role", "dev"]);
    const waitRes = JSON.parse(await waitP);

    check("per-seat inbox supports --unread, --mark-read, flag validation, and live --wait wake", () => {
      assert.equal(parseDurationMs("30m"), 1_800_000);
      assert.equal(parseDurationMs("1h"), 3_600_000);
      assert.equal(parseDurationMs("5s"), 5_000);
      assert.equal(parseDurationMs("bad"), null);
      assert.equal(unreadBare.items.length, 0);
      assert.ok(tid, "expected unread mention item in inbox-cos inbox");
      assert.equal(marked.marked, true);
      assert.equal(unread2.items.length, 0);
      assert.match(comboErr, /cannot be combined/);
      assert.equal(missingMarkVal.error, "invalid_flag");
      assert.equal(missingSeatJson.error, "missing_seat");
      assert.equal(waitRes.timeout, false);
      assert.equal(waitRes.event?.type, "inbox.item");
      assert.match(waitRes.event?.item?.last?.text || "", /follow-up ready/);
    });
  }

  // 18b. Pure unit tests & HTTP integration tests for `board.mjs sweep` (runs on all Node versions).
  check("sweep helpers parse durations, validate flags strictly, enforce ownership/label events, and protect CoS by default", () => {
    assert.equal(parseAgeDurationMs("7d"), 7 * 86_400_000);
    assert.equal(parseAgeDurationMs("24h"), 86_400_000);
    assert.equal(parseAgeDurationMs("30m"), 1_800_000);
    assert.equal(parseAgeDurationMs("2s"), 2_000);
    assert.equal(parseAgeDurationMs("0d"), null);
    assert.equal(parseAgeDurationMs("400d"), null);
    assert.equal(parseAgeDurationMs("7"), null);
    assert.equal(parseAgeDurationMs("bad"), null);

    assert.equal(formatAgeCompact(500), "1s");
    assert.equal(formatAgeCompact(45_000), "45s");
    assert.equal(formatAgeCompact(120_000), "2m");
    assert.equal(formatAgeCompact(7_200_000), "2h");
    assert.equal(formatAgeCompact(5 * 86_400_000), "5d");

    assert.equal(isCosSeatName("cos"), true);
    assert.equal(isCosSeatName("app-cos"), true);
    assert.equal(isCosSeatName("app-ops"), false);

    // Strict sweep CLI parsing: =values, missing values, unknown flags, inapplicable flags, stray positionals.
    const eqParsed = parseSweepArgs(["sweep", "--older-than=30d", "--channel=foo/status", "--apply", "--dry-run", "--json"]);
    assert.equal(eqParsed.flagError, null);
    assert.equal(eqParsed.olderThan, "30d");
    assert.equal(eqParsed.channel, "foo/status");
    assert.equal(eqParsed.dry, true);
    assert.equal(eqParsed.apply, true);
    assert.equal(eqParsed.json, true);

    const swallowedDry = parseSweepArgs(["sweep", "--seat", "--dry-run", "--apply", "--json"]);
    assert.match(swallowedDry.flagError || "", /--seat requires a seat name/);
    assert.equal(swallowedDry.dry, true);

    const typoFlag = parseSweepArgs(["sweep", "--chanel", "other/status", "--json"]);
    assert.match(typoFlag.flagError || "", /unknown or unsupported flag.*--chanel/);

    const inapplicable = parseSweepArgs(["sweep", "--wait", "10s", "--json"]);
    assert.match(inapplicable.flagError || "", /unknown or unsupported flag.*--wait/);

    const strayPos = parseSweepArgs(["sweep", "extra-arg", "--json"]);
    assert.match(strayPos.flagError || "", /unexpected argument.*extra-arg/);

    const slashChan = parseSweepArgs(["sweep", "--channel", "/", "--apply", "--dry-run", "--json"]);
    assert.match(slashChan.flagError || "", /--channel must be a valid channel name/);

    const blankChan = parseSweepArgs(["sweep", "--channel", "   ", "--json"]);
    assert.match(blankChan.flagError || "", /--channel requires/);

    // Ownership checks fail closed.
    const me = { principal: "usr_a", actor: "usr_a" };
    assert.equal(isOwnedSeatThread({ labels: { seat: "app-dev" }, by: { principal: "usr_a", profile: "app-dev" } }, me), true);
    assert.equal(isOwnedSeatThread({ labels: { seat: "app-dev" }, by: { principal: "usr_b", profile: "app-dev" } }, me), false);
    assert.equal(isOwnedSeatThread({ labels: { seat: "app-dev" }, by: { principal: "usr_a", profile: "other-seat" } }, me), false);
    assert.equal(isOwnedSeatThread({ labels: { seat: "app-dev" }, by: { principal: "usr_a", profile: null } }, me), false);
    assert.equal(isOwnedSeatThread({ labels: { seat: "app-dev" } }, me), false);

    // Lifecycle label event extraction and fail-closed freshness verification.
    assert.equal(hasUneditedRootChanges({ version: 4, revision: 4 }), false);
    assert.equal(hasUneditedRootChanges({ version: 5, revision: 4 }), true);
    assert.equal(hasUneditedRootChanges({ revision: 1 }), true);
    assert.equal(
      extractLatestLifecycleLabelMs(
        [
          { type: "labels.changed", createdAt: "2026-12-15T10:00:00.000Z", payload: { id: "m1", set: { state: "working" } } },
          { type: "labels.changed", createdAt: "2026-12-15T11:30:00.000Z", payload: { id: "m1", set: { machine: "box2" } } },
          { type: "labels.changed", createdAt: "2026-12-15T11:45:00.000Z", payload: { id: "m2", set: { state: "working" } } },
        ],
        "m1",
      ),
      Date.parse("2026-12-15T10:00:00.000Z"),
    );

    const nowMs = Date.parse("2026-12-15T12:00:00.000Z");
    const isoAgo = (ms) => new Date(nowMs - ms).toISOString();
    const staleEntry = { id: "m1", activityMs: nowMs - 10 * 86_400_000, thresholdMs: 7 * 86_400_000 };
    assert.equal(
      verifyLifecycleFreshness(staleEntry, { version: 2, revision: 2 }, { ok: false, reason: "events_unavailable" }, nowMs).status,
      "verified",
    );
    assert.deepEqual(
      verifyLifecycleFreshness(staleEntry, { version: 3, revision: 2 }, { ok: false, reason: "events_unavailable" }, nowMs),
      { status: "unverified", reason: "events_unavailable" },
    );
    assert.deepEqual(
      verifyLifecycleFreshness(
        staleEntry,
        { version: 68, revision: 2 },
        { ok: true, events: [], oldestMs: nowMs - 2 * 3_600_000 },
        nowMs,
      ),
      { status: "unverified", reason: "events_window_truncated" },
    );
    // Short recent-only event page (<100 events) or empty event list must still fail closed.
    assert.deepEqual(
      verifyLifecycleFreshness(
        staleEntry,
        { version: 5, revision: 2 },
        { ok: true, events: [], complete: true, oldestMs: 0 },
        nowMs,
      ),
      { status: "unverified", reason: "events_window_truncated" },
    );
    assert.deepEqual(
      verifyLifecycleFreshness(
        staleEntry,
        { version: 5, revision: 2 },
        { ok: true, events: [], complete: true, oldestMs: nowMs - staleEntry.thresholdMs },
        nowMs,
      ),
      { status: "unverified", reason: "events_window_truncated" },
    );
    // Malformed createdAt on a labels.changed event fails closed as events_unavailable.
    assert.deepEqual(
      verifyLifecycleFreshness(
        staleEntry,
        { version: 5, revision: 2 },
        {
          ok: true,
          events: [{ type: "labels.changed", createdAt: "not-a-date", payload: { id: "m1", set: { state: "working" } } }],
          oldestMs: nowMs - 8 * 86_400_000,
        },
        nowMs,
      ),
      { status: "unverified", reason: "events_unavailable" },
    );
    assert.equal(
      verifyLifecycleFreshness(
        staleEntry,
        { version: 68, revision: 2 },
        { ok: true, events: [], oldestMs: nowMs - 8 * 86_400_000 },
        nowMs,
      ).status,
      "verified",
    );
    const threads = [
      // Exactly at 7d boundary -> NOT swept (strict >)
      { message: { id: "t_eq", labels: { seat: "eq-seat", state: "working" }, createdAt: isoAgo(7 * 86_400_000) }, last: null },
      // 7d + 1s -> swept
      { message: { id: "t_old_work", labels: { seat: "old-work", state: "working", machine: "m1" }, createdAt: isoAgo(7 * 86_400_000 + 1000) }, last: null },
      // Root 10d old, but replied 2h ago -> kept alive by reply timestamp
      { message: { id: "t_replied", labels: { seat: "replied-seat", state: "working" }, createdAt: isoAgo(10 * 86_400_000) }, last: { createdAt: isoAgo(2 * 3_600_000) } },
      // Done 25h ago -> swept under 24h done threshold
      { message: { id: "t_old_done", labels: { seat: "old-done", state: "done" }, createdAt: isoAgo(25 * 3_600_000) }, last: null },
      // Done 23h ago -> kept
      { message: { id: "t_fresh_done", labels: { seat: "fresh-done", state: "done" }, createdAt: isoAgo(23 * 3_600_000) }, last: null },
      // Stale CoS 12d old -> protected by default, swept with includeCos
      { message: { id: "t_old_cos", labels: { seat: "app-cos", state: "working" }, createdAt: isoAgo(12 * 86_400_000) }, last: null },
      // Already closed / off / deleted / non-seat -> ignored completely
      { message: { id: "t_off", labels: { seat: "off-seat", state: "off", closed: "true" }, createdAt: isoAgo(30 * 86_400_000) }, last: null },
      { message: { id: "t_closed_state", labels: { seat: "closed-seat", state: "closed" }, createdAt: isoAgo(30 * 86_400_000) }, last: null },
      { message: { id: "t_deleted", deleted: true, labels: { seat: "del-seat", state: "working" }, createdAt: isoAgo(30 * 86_400_000) }, last: null },
      { message: { id: "t_non_seat", labels: { kind: "machine" }, createdAt: isoAgo(30 * 86_400_000) }, last: null },
      // Missing timestamp -> skipped safely
      { message: { id: "t_no_ts", labels: { seat: "no-ts", state: "working" } }, last: null },
    ];

    assert.equal(resolveThreadActivityMs(threads[2]), nowMs - 2 * 3_600_000);
    const defEval = evaluateSweepCandidates(threads, { nowMs });
    assert.deepEqual(defEval.candidates.map((c) => c.seat), ["old-work", "old-done"]);
    assert.deepEqual(defEval.protectedCos.map((c) => c.seat), ["app-cos"]);
    assert.deepEqual(defEval.kept.map((c) => c.seat).sort(), ["eq-seat", "fresh-done", "replied-seat"]);
    assert.deepEqual(defEval.skippedUnknownAge.map((c) => c.seat), ["no-ts"]);

    const incCosEval = evaluateSweepCandidates(threads, { nowMs, includeCos: true });
    assert.deepEqual(incCosEval.candidates.map((c) => c.seat), ["app-cos", "old-work", "old-done"]);
    assert.equal(incCosEval.protectedCos.length, 0);
  });

  {
    const sweepChan = "sweep-mock/status";
    const mkHome = join(scratch, "sweep-mock-home");
    mkdirSync(mkHome, { recursive: true });
    await runBoard(mkHome, ["checkin", "--seat", "mk-cos", "--channel", sweepChan, "--role", "cos"]);
    await runBoard(mkHome, ["checkin", "--seat", "mk-old", "--channel", sweepChan, "--role", "dev"]);
    await runBoard(mkHome, ["checkin", "--seat", "mk-done", "--channel", sweepChan, "--role", "dev"]);
    await runBoard(mkHome, ["status", "done", "shipped PR", "--seat", "mk-done", "--channel", sweepChan, "--role", "dev"]);
    await runBoard(mkHome, ["checkin", "--seat", "mk-reopen", "--channel", sweepChan, "--role", "dev"]);
    await runBoard(mkHome, ["checkin", "--seat", "mk-race", "--channel", sweepChan, "--role", "dev"]);
    await runBoard(mkHome, ["checkin", "--seat", "mk-fresh", "--channel", sweepChan, "--role", "dev"]);

    // Seed a foreign-principal stale seat thread that sweep must NEVER touch.
    const foreignMsg = mock.seedMessage({
      channel: sweepChan,
      text: "[mk-foreign] (dev, other-box) working — foreign seat",
      labels: { seat: "mk-foreign", state: "working", machine: "other-box" },
      by: mock.makeBy("mk-foreign", "usr_foreign"),
    });
    foreignMsg.createdAt = new Date(Date.now() - 14 * 86_400_000).toISOString();

    // Backdate mk-cos (10d), mk-old (9d), mk-done (30h), mk-reopen (10d), and mk-race (9d).
    const backdate = (seatName, agoMs) => {
      const iso = new Date(Date.now() - agoMs).toISOString();
      for (const m of mock.messages.values()) {
        if (m.channel === sweepChan && (m.labels?.seat === seatName || m.text?.startsWith(`[${seatName}]`))) {
          m.createdAt = iso;
          if (m.editedAt) m.editedAt = iso;
          const evs = mock.threadEvents.get(m.id);
          if (evs) {
            for (const ev of evs) ev.createdAt = iso;
          }
        }
      }
    };
    backdate("mk-cos", 10 * 86_400_000);
    backdate("mk-old", 9 * 86_400_000);
    backdate("mk-done", 30 * 3_600_000);
    backdate("mk-reopen", 10 * 86_400_000);
    backdate("mk-race", 9 * 86_400_000);

    // Record a recent label-only reopen event on mk-reopen (editedAt stays null, root stays 10d old, version > revision).
    const reopenMsg = [...mock.messages.values()].find((m) => m.channel === sweepChan && m.labels?.seat === "mk-reopen");
    reopenMsg.version = (reopenMsg.revision || 1) + 1;
    const reopenEv = {
      cursor: "9990",
      type: "labels.changed",
      createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      payload: { id: reopenMsg.id, set: { state: "working" }, unset: ["closed"] },
      message: reopenMsg,
    };
    mock.threadEvents.set(reopenMsg.id, [reopenEv]);
    if (!mock.channelEvents.has(sweepChan)) mock.channelEvents.set(sweepChan, []);
    mock.channelEvents.get(sweepChan).push(reopenEv);

    // Verify fail-closed behavior when /events returns 500 or 501, or when >100 recent unrelated
    // channel events push the reopen outside the 100-event window.
    mock.setFailEventsStatus(500);
    const previewErr500 = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--json"]));
    mock.setFailEventsStatus(501);
    const previewErr501 = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--json"]));
    mock.setFailEventsStatus(0);

    const savedChanEvents = [...mock.channelEvents.get(sweepChan)];
    const flooded = [...savedChanEvents];
    for (let n = 0; n < 105; n++) {
      flooded.push({
        cursor: String(10000 + n),
        type: "labels.changed",
        createdAt: new Date(Date.now() - 60_000 + n * 100).toISOString(),
        payload: { id: reopenMsg.id, set: { branch: `b-${n}` } },
        message: reopenMsg,
      });
    }
    mock.channelEvents.set(sweepChan, flooded);
    const previewFlooded = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--json"]));
    // Short recent-only event page (<100 events, e.g. after server-side reaction pruning) and empty page must also fail closed.
    mock.channelEvents.set(sweepChan, [
      {
        cursor: "11001",
        type: "labels.changed",
        createdAt: new Date(Date.now() - 30_000).toISOString(),
        payload: { id: reopenMsg.id, set: { branch: "short-page-1" } },
        message: reopenMsg,
      },
      {
        cursor: "11002",
        type: "labels.changed",
        createdAt: new Date(Date.now() - 20_000).toISOString(),
        payload: { id: reopenMsg.id, set: { branch: "short-page-2" } },
        message: reopenMsg,
      },
    ]);
    const previewShortRecent = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--json"]));
    mock.channelEvents.set(sweepChan, []);
    const previewEmptyEvents = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--json"]));
    mock.channelEvents.set(sweepChan, savedChanEvents);

    // Strict flag validation: bad duration, missing value, --seat --dry-run --apply, typo flag, slash channel, =value syntax.
    const badFlag = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--older-than", "0d", "--json"]));
    const missingVal = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--done-older-than", "--apply", "--json"]));
    const swallowedDryRun = JSON.parse(
      await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--seat", "--dry-run", "--apply", "--json"]),
    );
    const typoChan = JSON.parse(await runBoard(mkHome, ["sweep", "--chanel", sweepChan, "--json"]));
    const slashChanOut = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", "/", "--apply", "--dry-run", "--json"]));
    const eqDry = JSON.parse(
      await runBoard(mkHome, ["sweep", `--channel=${sweepChan}`, "--older-than=30d", "--apply", "--dry-run", "--json"]),
    );
    const dryClamp = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--older-than", "12h", "--apply", "--dry-run", "--json"]));

    // Preview skips foreign, keeps fresh + label-reopened, protects CoS, lists mk-old, mk-done, mk-race.
    const preview = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--json"]));
    const previewText = await runBoard(mkHome, ["sweep", "--channel", sweepChan]);

    // Inject a concurrent state change right before mk-race's atomic label write to verify 409 label_conflict skip.
    const raceMsg = [...mock.messages.values()].find((m) => m.channel === sweepChan && m.labels?.seat === "mk-race");
    mock.setOnBeforeLabel(({ msg }) => {
      if (msg.id === raceMsg.id) {
        msg.labels.state = "blocked";
      } else {
        // Re-arm until mk-race is hit.
        mock.setOnBeforeLabel(({ msg: m2 }) => {
          if (m2.id === raceMsg.id) m2.labels.state = "blocked";
        });
      }
    });

    const applied = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--apply", "--json"]));
    const afterApply = JSON.parse(await runBoard(mkHome, ["read", "--channel", sweepChan, "--limit", "20", "--json"]));
    const appliedCos = JSON.parse(await runBoard(mkHome, ["sweep", "--channel", sweepChan, "--include-cos", "--apply", "--json"]));
    const afterCos = JSON.parse(await runBoard(mkHome, ["read", "--channel", sweepChan, "--limit", "20", "--json"]));

    check("sweep enforces strict flags, principal ownership, fail-closed label freshness, atomic preconditions, and CoS guard", () => {
      assert.match(badFlag.error || "", /invalid --older-than/);
      assert.match(missingVal.error || "", /--done-older-than requires a duration/);
      assert.match(swallowedDryRun.error || "", /--seat requires a seat name/);
      assert.match(typoChan.error || "", /unknown or unsupported flag.*--chanel/);
      assert.match(slashChanOut.error || "", /--channel must be a valid channel name/);
      assert.equal(eqDry.mode, "dry-run");
      assert.equal(eqDry.olderThan, "30d");
      assert.equal(eqDry.channel, sweepChan);
      assert.equal(dryClamp.mode, "dry-run");
      assert.equal(dryClamp.doneOlderThan, "12h", "omitted --done-older-than should clamp to smaller --older-than");

      // Fail-closed on /events 500, 501, and >100-event window truncation inside freshness threshold.
      assert.ok(previewErr500.skippedUnverified.some((u) => u.seat === "mk-reopen" && u.unverifiedReason === "events_unavailable"));
      assert.ok(!previewErr500.candidates.some((c) => c.seat === "mk-reopen"));
      assert.ok(previewErr501.skippedUnverified.some((u) => u.seat === "mk-reopen" && u.unverifiedReason === "events_unavailable"));
      assert.ok(!previewErr501.candidates.some((c) => c.seat === "mk-reopen"));
      assert.ok(previewFlooded.skippedUnverified.some((u) => u.seat === "mk-reopen" && u.unverifiedReason === "events_window_truncated"));
      assert.ok(!previewFlooded.candidates.some((c) => c.seat === "mk-reopen"));
      assert.ok(previewShortRecent.skippedUnverified.some((u) => u.seat === "mk-reopen" && u.unverifiedReason === "events_window_truncated"));
      assert.ok(!previewShortRecent.candidates.some((c) => c.seat === "mk-reopen"));
      assert.ok(previewEmptyEvents.skippedUnverified.some((u) => u.seat === "mk-reopen" && u.unverifiedReason === "events_window_truncated"));
      assert.ok(!previewEmptyEvents.candidates.some((c) => c.seat === "mk-reopen"));

      assert.equal(preview.mode, "preview");
      assert.deepEqual(preview.candidates.map((c) => c.seat).sort(), ["mk-done", "mk-old", "mk-race"]);
      assert.deepEqual(preview.protectedCos.map((c) => c.seat), ["mk-cos"]);
      assert.deepEqual(preview.skippedForeign.map((c) => c.seat), ["mk-foreign"]);
      assert.equal(preview.keptCount, 2, "mk-fresh and label-reopened mk-reopen must both be kept");
      assert.match(previewText, /Run again with --apply to close 3 inactive seat thread/);

      assert.equal(applied.mode, "apply");
      assert.deepEqual(applied.closed.map((c) => c.seat).sort(), ["mk-done", "mk-old"]);
      assert.deepEqual(applied.skippedDrifted.map((c) => c.seat), ["mk-race"]);
      assert.equal(applied.skippedDrifted[0].driftReason, "label_conflict");
      assert.deepEqual(applied.skippedForeign.map((c) => c.seat), ["mk-foreign"]);
      assert.equal(applied.failed.length, 0);
      assert.deepEqual(applied.protectedCos.map((c) => c.seat), ["mk-cos"]);

      const bySeat = Object.fromEntries(afterApply.threads.map((t) => [t.message.labels.seat, t]));
      assert.equal(bySeat["mk-old"].message.labels.state, "off");
      assert.equal(bySeat["mk-old"].message.labels.closed, "true");
      assert.match(bySeat["mk-old"].last?.text || "", /\[ops\] swept inactive seat mk-old/);
      assert.equal(bySeat["mk-done"].message.labels.state, "off");
      assert.equal(bySeat["mk-done"].message.labels.closed, "true");
      assert.equal(bySeat["mk-race"].message.labels.state, "blocked", "conflicted card must not be overwritten");
      assert.notEqual(bySeat["mk-race"].message.labels.closed, "true");
      assert.equal(bySeat["mk-reopen"].message.labels.state, "working", "label-reopened card must stay open");
      assert.equal(bySeat["mk-foreign"].message.labels.state, "working", "foreign-principal card must never be touched");
      assert.notEqual(bySeat["mk-foreign"].message.labels.closed, "true");
      assert.equal(bySeat["mk-cos"].message.labels.state, "working");
      assert.notEqual(bySeat["mk-cos"].message.labels.closed, "true");
      assert.equal(bySeat["mk-fresh"].message.labels.state, "working");

      // Second sweep with --include-cos closes mk-cos (mk-race is also eligible now that hook cleared) while keeping fresh/reopen/foreign.
      assert.ok(appliedCos.closed.map((c) => c.seat).includes("mk-cos"));
      const bySeatCos = Object.fromEntries(afterCos.threads.map((t) => [t.message.labels.seat, t]));
      assert.equal(bySeatCos["mk-cos"].message.labels.state, "off");
      assert.equal(bySeatCos["mk-cos"].message.labels.closed, "true");
      assert.equal(bySeatCos["mk-fresh"].message.labels.state, "working");
      assert.equal(bySeatCos["mk-reopen"].message.labels.state, "working");
      assert.equal(bySeatCos["mk-foreign"].message.labels.state, "working");
    });
  }

  // 18e. Multi-runtime seat lifecycle (`runtime=gemini|grok`), env-var identity, `checkout --if-open`,
  // seat-launch --runtime agy/grok end-to-end, and runtime lifecycle hooks (runs on ALL Node versions).
  {
    const rtHome = join(scratch, "rt-mock-home");
    const rtRepo = join(scratch, "rt-mock-repo");
    mkdirSync(join(rtHome, ".claude", "scripts"), { recursive: true });
    mkdirSync(rtRepo, { recursive: true });
    await execFileAsync("git", ["init", "-q"], { cwd: rtRepo });
    const rtChan = "rt-mock-repo/status";

    await runBoard(rtHome, ["checkin", "--channel", rtChan, "--project", "rt-mock-repo"], {
      AGENT_KIT_SEAT: "rm-review2",
      AGENT_KIT_ROLE: "review",
      AGENT_KIT_RUNTIME: "agy",
    });
    await runBoard(rtHome, ["status", "working", "reviewing PR #5", "--project", "rt-mock-repo"], {
      AGENT_KIT_SEAT: "rm-review2",
      AGENT_KIT_ROLE: "review",
      AGENT_KIT_RUNTIME: "gemini",
    });
    const r1 = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "10", "--json"]));

    // Switching seat to claude unsets `runtime` label.
    await runBoard(rtHome, [
      "checkin",
      "--channel",
      rtChan,
      "--seat",
      "rm-review2",
      "--role",
      "review",
      "--runtime",
      "claude",
      "--project",
      "rt-mock-repo",
    ]);
    const r2 = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "10", "--json"]));

    // `checkout --if-open` closes once and is a no-op on repeat (no ghost off card).
    const c1 = await runBoard(rtHome, [
      "checkout",
      "done",
      "--if-open",
      "--channel",
      rtChan,
      "--seat",
      "rm-review2",
      "--project",
      "rt-mock-repo",
    ]);
    const c2 = await runBoard(rtHome, [
      "checkout",
      "done",
      "--if-open",
      "--channel",
      rtChan,
      "--seat",
      "rm-review2",
      "--project",
      "rt-mock-repo",
    ]);
    const r3 = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "10", "--json"]));

    // End-to-end `seat-launch.mjs --runtime agy` with fake binary: pre-checkin -> env -> exit checkout.
    const fakeEnvLog = join(scratch, "rt-mock-agy.env");
    const fakeAgy = join(scratch, "rt-mock-agy.sh");
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env bash
printf 'SEAT=%s\nROLE=%s\nRUNTIME=%s\nCHECKIN_AT=%s\nARG1=%s\n' "$AGENT_KIT_SEAT" "$AGENT_KIT_ROLE" "$AGENT_KIT_RUNTIME" "$AGENT_KIT_CHECKIN_AT" "$1" > "$FAKE_ENV_LOG"
`,
    );
    chmodSync(fakeAgy, 0o755);
    await execFileAsync(
      process.execPath,
      [join(REPO_DIR, "scripts", "seat-launch.mjs"), "review", "rm-agy2", "--runtime", "agy", "--cwd", rtRepo],
      {
        env: {
          ...process.env,
          HOME: rtHome,
          BOARD_URL: boardUrl,
          BOARD_TOKEN: "test-token",
          AGENT_KIT_BOARD_MJS: BOARD_MJS,
          AGENT_KIT_AGY_BIN: fakeAgy,
          FAKE_ENV_LOG: fakeEnvLog,
        },
      },
    );
    const agyEnv = readFileSync(fakeEnvLog, "utf8");
    const rAgy = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "10", "--json"]));

    // Grok SessionStart (stale AGENT_KIT_CHECKIN_AT re-checks in) + SessionEnd (closes with --if-open).
    const { stdout: grokStartOut } = await execFileAsync(
      process.execPath,
      [join(REPO_DIR, "hooks", "runtime-session-start.mjs")],
      {
        cwd: rtRepo,
        env: cleanSeatEnv({
          HOME: rtHome,
          BOARD_URL: boardUrl,
          BOARD_TOKEN: "test-token",
          AGENT_KIT_BOARD_MJS: BOARD_MJS,
          AGENT_KIT_SEAT: "rm-grok2",
          AGENT_KIT_ROLE: "dev",
          AGENT_KIT_RUNTIME: "grok",
          AGENT_KIT_CHECKIN_AT: String(Date.now() - 60_000),
          GROK_HOOK_EVENT: "SessionStart",
        }),
      },
    );
    const rGrokOpen = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "10", "--json"]));
    await execFileAsync(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-end.mjs")], {
      cwd: rtRepo,
      env: cleanSeatEnv({
        HOME: rtHome,
        BOARD_URL: boardUrl,
        BOARD_TOKEN: "test-token",
        AGENT_KIT_BOARD_MJS: BOARD_MJS,
        AGENT_KIT_SEAT: "rm-grok2",
        AGENT_KIT_ROLE: "dev",
        AGENT_KIT_RUNTIME: "grok",
        GROK_HOOK_EVENT: "SessionEnd",
      }),
    });
    const rGrokClosed = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "10", "--json"]));

    check("multi-runtime lifecycle, checkout --if-open, seat-launch --runtime agy, and Grok hooks work end-to-end", () => {
      assert.equal(normalizeRuntime("agy"), "gemini");
      assert.equal(normalizeRuntime("antigravity"), "gemini");
      assert.equal(normalizeRuntime("gemini"), "gemini");
      assert.equal(normalizeRuntime("grok"), "grok");
      assert.equal(normalizeRuntime("claude"), "claude");
      assert.equal(normalizeRuntime("claude-code"), "claude");
      assert.equal(normalizeRuntime(""), null);
      assert.equal(normalizeRuntime("bad runtime!"), null);

      const t1 = r1.threads.find((t) => t.message.labels.seat === "rm-review2");
      assert.equal(t1.message.labels.runtime, "gemini");
      assert.equal(t1.message.labels.state, "working");

      const t2 = r2.threads.find((t) => t.message.labels.seat === "rm-review2");
      assert.equal(t2.message.labels.runtime, undefined);

      assert.match(c1, /checked out/);
      assert.match(c2, /no open thread; nothing to check out/);
      const rmReviewThreads = r3.threads.filter((t) => t.message.labels.seat === "rm-review2");
      assert.equal(rmReviewThreads.length, 1);
      assert.equal(rmReviewThreads[0].message.labels.state, "off");
      assert.equal(rmReviewThreads[0].message.labels.closed, "true");

      assert.match(agyEnv, /SEAT=rm-agy2/);
      assert.match(agyEnv, /ROLE=review/);
      assert.match(agyEnv, /RUNTIME=gemini/);
      assert.match(agyEnv, /CHECKIN_AT=\d+/);
      assert.match(agyEnv, /ARG1=-i/);
      const agyT = rAgy.threads.find((t) => t.message.labels.seat === "rm-agy2");
      assert.ok(agyT, "seat-launch --runtime agy must check in rm-agy2");
      assert.equal(agyT.message.labels.runtime, "gemini");
      assert.equal(agyT.message.labels.state, "off");
      assert.equal(agyT.message.labels.closed, "true");

      assert.equal(grokStartOut.trim(), "");
      const grokOpenT = rGrokOpen.threads.find((t) => t.message.labels.seat === "rm-grok2");
      assert.ok(grokOpenT, "stale AGENT_KIT_CHECKIN_AT must trigger SessionStart re-checkin");
      assert.equal(grokOpenT.message.labels.runtime, "grok");
      assert.equal(grokOpenT.message.labels.state, "working");
      const grokClosedT = rGrokClosed.threads.find((t) => t.message.labels.seat === "rm-grok2");
      assert.equal(grokClosedT.message.labels.state, "off");
      assert.equal(grokClosedT.message.labels.closed, "true");
    });

    // 18b. Hardening regressions: fake grok launch, missing binary preflight, launch-id ownership,
    // subagent SessionEnd ignore, quick /new reopen within 30s, board.py Claude runtime clear,
    // and non-blocking board-reminder.mjs under GROK_HOOK_EVENT.
    const fakeGrokLog = join(scratch, "rt-mock-grok.env");
    const fakeGrok = join(scratch, "rt-mock-grok.sh");
    writeFileSync(
      fakeGrok,
      `#!/usr/bin/env bash
printf 'SEAT=%s\nROLE=%s\nRUNTIME=%s\nLAUNCH_ID=%s\nTHREAD_FILE=%s\nARG1=%s\n' "$AGENT_KIT_SEAT" "$AGENT_KIT_ROLE" "$AGENT_KIT_RUNTIME" "$AGENT_KIT_LAUNCH_ID" "$AGENT_KIT_THREAD_FILE" "$1" > "$FAKE_GROK_LOG"
`,
    );
    chmodSync(fakeGrok, 0o755);
    await execFileAsync(
      process.execPath,
      [join(REPO_DIR, "scripts", "seat-launch.mjs"), "dev", "rm-grok-e2e", "--runtime", "grok", "--cwd", rtRepo],
      {
        env: {
          ...process.env,
          HOME: rtHome,
          BOARD_URL: boardUrl,
          BOARD_TOKEN: "test-token",
          AGENT_KIT_BOARD_MJS: BOARD_MJS,
          AGENT_KIT_GROK_BIN: fakeGrok,
          FAKE_GROK_LOG: fakeGrokLog,
        },
      },
    );
    const grokE2eEnv = readFileSync(fakeGrokLog, "utf8");
    const rGrokE2e = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "20", "--json"]));

    // Missing binary must fail BEFORE pre-launch checkin (zero ghost thread).
    let missingBinExit = 0;
    try {
      await execFileAsync(
        process.execPath,
        [join(REPO_DIR, "scripts", "seat-launch.mjs"), "review", "rm-ghost", "--runtime", "agy", "--cwd", rtRepo],
        {
          env: {
            ...process.env,
            HOME: rtHome,
            BOARD_URL: boardUrl,
            BOARD_TOKEN: "test-token",
            AGENT_KIT_BOARD_MJS: BOARD_MJS,
            AGENT_KIT_AGY_BIN: "/no/such/agy-binary-anywhere",
          },
        },
      );
    } catch (err) {
      missingBinExit = err.code ?? 1;
    }
    const rGhost = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "20", "--json"]));

    // Stale pane exit with old launch_id must NOT close newer launch's thread or archive handoff.
    const handoffDir = join(rtHome, "dev", "handoffs", "rt-mock-repo");
    mkdirSync(handoffDir, { recursive: true });
    const handoffPath = join(handoffDir, "rm-relaunch.md");
    writeFileSync(handoffPath, "# Active handoff for relaunch B\n");
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-relaunch",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "launchA111",
      "--project",
      "rt-mock-repo",
    ]);
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-relaunch",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "launchB222",
      "--project",
      "rt-mock-repo",
    ]);
    const staleCheckoutOut = await runBoard(rtHome, [
      "checkout",
      "session closed",
      "--if-open",
      "--seat",
      "rm-relaunch",
      "--expect-launch",
      "launchA111",
      "--project",
      "rt-mock-repo",
    ]);
    const rRelaunch = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "20", "--json"]));
    const handoffSurvivedStaleExit = existsSync(handoffPath);

    // Grok subagent SessionEnd must NOT close parent seat's open thread.
    const subagentEndRes = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-end.mjs")], {
        cwd: rtRepo,
        env: {
          ...process.env,
          HOME: rtHome,
          BOARD_URL: boardUrl,
          BOARD_TOKEN: "test-token",
          AGENT_KIT_BOARD_MJS: BOARD_MJS,
          AGENT_KIT_SEAT: "rm-relaunch",
          AGENT_KIT_ROLE: "dev",
          AGENT_KIT_RUNTIME: "grok",
          AGENT_KIT_LAUNCH_ID: "launchB222",
          GROK_HOOK_EVENT: "SessionEnd",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.on("error", rejectPromise);
      child.on("exit", (code) => resolvePromise(code));
      child.stdin.end(JSON.stringify({ subagentType: "explore", reason: "shutdown" }));
    });
    const rAfterSubagent = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "20", "--json"]));

    // Quick /new within 30s: SessionEnd deletes threadFile, then SessionStart reopens seat!
    const quickThreadFile = join(rtHome, "dev", "handoffs", "rt-mock-repo", "board", "rm-relaunch.json");
    assert.ok(existsSync(quickThreadFile), "precondition: threadFile exists before /new");
    await execFileAsync(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-end.mjs")], {
      cwd: rtRepo,
      env: cleanSeatEnv({
        HOME: rtHome,
        BOARD_URL: boardUrl,
        BOARD_TOKEN: "test-token",
        AGENT_KIT_BOARD_MJS: BOARD_MJS,
        AGENT_KIT_SEAT: "rm-relaunch",
        AGENT_KIT_ROLE: "dev",
        AGENT_KIT_RUNTIME: "grok",
        AGENT_KIT_LAUNCH_ID: "launchB222",
        GROK_HOOK_EVENT: "SessionEnd",
      }),
    });
    const threadFileGoneAfterEnd = !existsSync(quickThreadFile);
    await execFileAsync(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-start.mjs")], {
      cwd: rtRepo,
      env: cleanSeatEnv({
        HOME: rtHome,
        BOARD_URL: boardUrl,
        BOARD_TOKEN: "test-token",
        AGENT_KIT_BOARD_MJS: BOARD_MJS,
        AGENT_KIT_SEAT: "rm-relaunch",
        AGENT_KIT_ROLE: "dev",
        AGENT_KIT_RUNTIME: "grok",
        AGENT_KIT_LAUNCH_ID: "launchB222",
        AGENT_KIT_CHECKIN_AT: String(Date.now()),
        AGENT_KIT_THREAD_FILE: quickThreadFile,
        GROK_HOOK_EVENT: "SessionStart",
      }),
    });
    const rAfterQuickNew = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "20", "--json"]));

    // Real board.py Claude checkin (no --runtime flag, Claude session file on disk) clears stale runtime=gemini.
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-claude-swap",
      "--role",
      "review",
      "--runtime",
      "gemini",
      "--project",
      "rt-mock-repo",
    ]);
    const sessionsDir = join(rtHome, ".claude", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, `${process.pid}.json`),
      JSON.stringify({
        pid: process.pid,
        cwd: rtRepo,
        name: "rm-claude-swap",
        nameSource: "user",
        sessionId: "sess-claude-swap",
      }),
    );
    await execFileAsync("python3", [join(REPO_DIR, "scripts", "board.py"), "checkin"], {
      cwd: rtRepo,
      env: {
        ...process.env,
        HOME: rtHome,
        BOARD_URL: boardUrl,
        BOARD_TOKEN: "test-token",
        AGENT_KIT_BOARD_MJS: BOARD_MJS,
      },
    });
    const rAfterClaudeSwap = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "20", "--json"]));

    // board-reminder.mjs under GROK_HOOK_EVENT exits immediately even with an open stdin pipe.
    const reminderTimingMs = await new Promise((resolvePromise, rejectPromise) => {
      const startedAt = Date.now();
      const child = spawn(process.execPath, [join(REPO_DIR, "hooks", "board-reminder.mjs")], {
        cwd: rtRepo,
        env: {
          ...process.env,
          HOME: rtHome,
          GROK_HOOK_EVENT: "Stop",
          BOARD_URL: "http://127.0.0.1:1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectPromise(new Error("board-reminder.mjs hung waiting on open stdin under GROK_HOOK_EVENT"));
      }, 3000);
      child.on("exit", (code) => {
        clearTimeout(timer);
        if (code !== 0) rejectPromise(new Error(`unexpected exit ${code}`));
        else resolvePromise(Date.now() - startedAt);
      });
      // Intentionally leave child.stdin open!
    });

    check("multi-runtime hardening: grok launcher, missing-bin preflight, launch-id ownership, subagent ignore, quick /new, Claude runtime clear, non-blocking Grok reminder", () => {
      assert.match(grokE2eEnv, /SEAT=rm-grok-e2e/);
      assert.match(grokE2eEnv, /ROLE=dev/);
      assert.match(grokE2eEnv, /RUNTIME=grok/);
      assert.match(grokE2eEnv, /LAUNCH_ID=[a-f0-9]{12}/);
      assert.match(grokE2eEnv, /ARG1=--rules/);
      const grokE2eT = rGrokE2e.threads.find((t) => t.message.labels.seat === "rm-grok-e2e");
      assert.ok(grokE2eT, "seat-launch --runtime grok must check in rm-grok-e2e");
      assert.equal(grokE2eT.message.labels.runtime, "grok");
      assert.equal(grokE2eT.message.labels.state, "off");
      assert.equal(grokE2eT.message.labels.closed, "true");

      assert.equal(missingBinExit, 1, "missing runtime binary must exit 1");
      assert.equal(
        rGhost.threads.some((t) => t.message.labels.seat === "rm-ghost"),
        false,
        "missing runtime binary must not leave a ghost Board thread",
      );

      assert.match(staleCheckoutOut, /no open thread owned by launch launchA111; skipping checkout/);
      const relaunchT = rRelaunch.threads.find((t) => t.message.labels.seat === "rm-relaunch");
      assert.equal(relaunchT.message.labels.state, "working");
      assert.equal(relaunchT.message.labels.launch_id, "launchB222");
      assert.equal(handoffSurvivedStaleExit, true, "stale launch exit must not archive active relaunch handoff");

      assert.equal(subagentEndRes, 0);
      const afterSubT = rAfterSubagent.threads.find((t) => t.message.labels.seat === "rm-relaunch");
      assert.equal(afterSubT.message.labels.state, "working", "subagent SessionEnd must leave parent seat open");

      assert.equal(threadFileGoneAfterEnd, true, "SessionEnd must remove local thread file");
      const afterQuickNewOpen = rAfterQuickNew.threads.find(
        (t) =>
          t.message.labels.seat === "rm-relaunch" &&
          t.message.labels.state === "working" &&
          t.message.labels.closed !== "true",
      );
      assert.ok(afterQuickNewOpen, "quick /new within 30s must reopen seat with an active working thread");
      assert.equal(afterQuickNewOpen.message.labels.launch_id, "launchB222");
      assert.ok(existsSync(quickThreadFile), "quick /new SessionStart must recreate threadFile");

      const swappedT = rAfterClaudeSwap.threads.find((t) => t.message.labels.seat === "rm-claude-swap");
      assert.ok(swappedT, "board.py Claude checkin must resume rm-claude-swap");
      assert.equal(swappedT.message.labels.runtime, undefined, "real board.py Claude checkin must clear stale runtime=gemini");

      assert.ok(reminderTimingMs < 2500, `board-reminder.mjs returned quickly (${reminderTimingMs}ms)`);
    });

    // 18c. Launch ownership continuity across status creation/rollover, conditional hook re-checkin,
    // --keep-handoff across /new, equals-form flags, and fail-closed invalid --expect-launch.
    // (a) Quick /new preserved the seeded local handoff (via --keep-handoff in runtime-session-end.mjs).
    const handoffSurvivedQuickNew = existsSync(handoffPath);

    // (b) Stale pane A firing a late SessionStart (after 30s) must NOT overwrite live launch B.
    await execFileAsync(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-start.mjs")], {
      cwd: rtRepo,
      env: {
        ...process.env,
        HOME: rtHome,
        BOARD_URL: boardUrl,
        BOARD_TOKEN: "test-token",
        AGENT_KIT_BOARD_MJS: BOARD_MJS,
        AGENT_KIT_SEAT: "rm-relaunch",
        AGENT_KIT_ROLE: "dev",
        AGENT_KIT_RUNTIME: "grok",
        AGENT_KIT_LAUNCH_ID: "launchA111",
        AGENT_KIT_CHECKIN_AT: String(Date.now() - 60_000),
        GROK_HOOK_EVENT: "SessionStart",
      },
    });
    const rAfterStaleStart = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "20", "--json"]));

    // (c) Invalid --expect-launch fails closed (does NOT fall through to unconditional checkout).
    const invalidExpectOut = await runBoard(rtHome, [
      "checkout",
      "session closed",
      "--if-open",
      "--seat=rm-relaunch",
      "--expect-launch=bad id!",
      "--project=rt-mock-repo",
    ]);
    const rAfterInvalidExpect = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "20", "--json"]));

    // (d) status-created card (simulating missed pre-checkin) -> midnight rollover -> --expect-launch checkout.
    await runBoard(
      rtHome,
      ["status", "working", "first status after offline checkin", "--project", "rt-mock-repo"],
      {
        AGENT_KIT_SEAT: "rm-status-own",
        AGENT_KIT_ROLE: "dev",
        AGENT_KIT_RUNTIME: "grok",
        AGENT_KIT_LAUNCH_ID: "launchS999",
      },
    );
    const statusTfPath = join(rtHome, "dev", "handoffs", "rt-mock-repo", "board", "rm-status-own.json");
    const statusTfInitial = JSON.parse(readFileSync(statusTfPath, "utf8"));
    // Backdate the status-created root to yesterday so the next status triggers midnight rollover!
    const statusRootBeforeRoll = [...mock.messages.values()].find(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-status-own" && !m.re && m.labels?.closed !== "true",
    );
    statusRootBeforeRoll.createdAt = new Date(Date.now() - 36 * 3_600_000).toISOString();
    await runBoard(
      rtHome,
      ["status", "working", "rolled over after midnight", "--project", "rt-mock-repo"],
      {
        AGENT_KIT_SEAT: "rm-status-own",
        AGENT_KIT_ROLE: "dev",
        AGENT_KIT_RUNTIME: "grok",
        AGENT_KIT_LAUNCH_ID: "launchS999",
      },
    );
    const statusTfRolled = JSON.parse(readFileSync(statusTfPath, "utf8"));
    const rRolled = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "20", "--json"]));
    const statusCheckoutOut = await runBoard(rtHome, [
      "checkout",
      "session closed",
      "--if-open",
      "--seat=rm-status-own",
      "--expect-launch=launchS999",
      "--project=rt-mock-repo",
    ]);
    const rStatusClosed = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "20", "--json"]));

    // (e) board.py --runtime=claude and --seat=rm-eq-seat override env cleanly (equals-form parsing).
    const { stdout: eqRuntimeDry } = await execFileAsync(
      "python3",
      [join(REPO_DIR, "scripts", "board.py"), "checkin", "--runtime=claude", "--seat=rm-eq-seat", "--dry-run"],
      {
        cwd: rtRepo,
        env: {
          ...process.env,
          HOME: rtHome,
          AGENT_KIT_SEAT: "rm-env-seat",
          AGENT_KIT_ROLE: "dev",
          AGENT_KIT_RUNTIME: "grok",
        },
      },
    );

    // (f) Stale pane A env-scoped status/checkout cannot hijack a replacement Claude card
    // or roll over / edit another launch's (even yesterday's) card.
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-stale-guard",
      "--role",
      "dev",
      "--runtime",
      "claude",
      "--project",
      "rt-mock-repo",
    ]);
    const staleEnv = {
      ...process.env,
      HOME: rtHome,
      BOARD_URL: boardUrl,
      BOARD_TOKEN: "test-token",
      AGENT_KIT_SEAT: "rm-stale-guard",
      AGENT_KIT_ROLE: "dev",
      AGENT_KIT_RUNTIME: "grok",
      AGENT_KIT_LAUNCH_ID: "oldA1111",
    };
    const { stdout: staleStatusOnClaude } = await execFileAsync(
      process.execPath,
      [BOARD_MJS, "status", "working", "stale A must not hijack claude", "--seat", "rm-stale-guard", "--project", "rt-mock-repo"],
      { cwd: rtRepo, env: staleEnv },
    );
    const { stdout: staleCheckoutOnClaude } = await execFileAsync(
      process.execPath,
      [BOARD_MJS, "checkout", "stale A exit", "--if-open", "--seat", "rm-stale-guard", "--project", "rt-mock-repo"],
      { cwd: rtRepo, env: staleEnv },
    );
    const rAfterStaleClaude = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "30", "--json"]));

    // Stale A against B's yesterday card must NOT roll it over or edit it.
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-yest-b",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "newB2222",
      "--project",
      "rt-mock-repo",
    ]);
    const yestBRoot = [...mock.messages.values()].find(
      (m) => m.channel === rtChan && !m.re && m.labels.seat === "rm-yest-b" && m.labels.closed !== "true",
    );
    assert.ok(yestBRoot);
    yestBRoot.createdAt = new Date(Date.now() - 36 * 3600 * 1000).toISOString();
    const { stdout: staleStatusOnYestB } = await execFileAsync(
      process.execPath,
      [BOARD_MJS, "status", "working", "stale A must not rollover B", "--seat", "rm-yest-b", "--project", "rt-mock-repo"],
      {
        cwd: rtRepo,
        env: {
          ...staleEnv,
          AGENT_KIT_SEAT: "rm-yest-b",
          AGENT_KIT_LAUNCH_ID: "oldA1111",
        },
      },
    );
    const rAfterStaleYestB = JSON.parse(await runBoard(rtHome, ["read", "--channel", rtChan, "--limit", "30", "--json"]));

    // (g) Launch A checkout must NOT delete a newer Claude local thread file or handoff.
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-local-race",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "launchA777",
      "--project",
      "rt-mock-repo",
    ]);
    const raceTf = join(rtHome, "dev", "handoffs", "rt-mock-repo", "board", "rm-local-race.json");
    const raceHandoffDir = join(rtHome, "dev", "handoffs", "rt-mock-repo");
    mkdirSync(raceHandoffDir, { recursive: true });
    const raceHandoff = join(raceHandoffDir, "rm-local-race.md");
    writeFileSync(raceHandoff, "# Newer Claude handoff\n");
    writeFileSync(
      raceTf,
      JSON.stringify({
        channel: rtChan,
        thread: "newer-claude-thread-id",
        at: "12:00",
        role: "dev",
        machine: "test-host",
        state: "working",
      }),
    );
    await runBoard(rtHome, [
      "checkout",
      "launch A closing",
      "--if-open",
      "--seat",
      "rm-local-race",
      "--expect-launch",
      "launchA777",
      "--project",
      "rt-mock-repo",
    ]);
    const claudeTfSurvived = existsSync(raceTf) && JSON.parse(readFileSync(raceTf, "utf8")).thread === "newer-claude-thread-id";
    const claudeHandoffSurvived = existsSync(raceHandoff);

    check("launch ownership survives status creation/rollover, conditional SessionStart protects active owner, /new keeps handoff, and --flag=val + invalid --expect-launch behave strictly", () => {
      assert.equal(handoffSurvivedQuickNew, true, "intermediate Grok SessionEnd (/new) must preserve local handoff");

      const liveAfterStale = rAfterStaleStart.threads.find(
        (t) => t.message.labels.seat === "rm-relaunch" && t.message.labels.closed !== "true",
      );
      assert.ok(liveAfterStale);
      assert.equal(liveAfterStale.message.labels.launch_id, "launchB222", "stale pane A late SessionStart must not steal ownership from B");

      assert.match(invalidExpectOut, /invalid --expect-launch value; skipping checkout/);
      const liveAfterInvalid = rAfterInvalidExpect.threads.find(
        (t) => t.message.labels.seat === "rm-relaunch" && t.message.labels.closed !== "true",
      );
      assert.ok(liveAfterInvalid, "invalid --expect-launch must fail closed and leave thread open");
      assert.equal(liveAfterInvalid.message.labels.state, "working");

      assert.equal(statusTfInitial.launchId, "launchS999", "status-created card must cache launchId");
      assert.equal(statusTfRolled.launchId, "launchS999", "midnight-rolled-over card must preserve launchId");
      const rolledOpen = rRolled.threads.find(
        (t) => t.message.labels.seat === "rm-status-own" && t.message.labels.closed !== "true",
      );
      assert.ok(rolledOpen, "midnight rollover must create a fresh open thread");
      assert.equal(rolledOpen.message.labels.launch_id, "launchS999", "rolled-over root must carry launch_id");
      assert.match(statusCheckoutOut, /checked out/);
      const statusStillOpen = rStatusClosed.threads.some(
        (t) => t.message.labels.seat === "rm-status-own" && t.message.labels.closed !== "true",
      );
      assert.equal(statusStillOpen, false, "expect-launch checkout must close status-rolled-over thread");

      assert.doesNotMatch(eqRuntimeDry, /runtime=grok/, "--runtime=claude must override AGENT_KIT_RUNTIME=grok");
      assert.match(eqRuntimeDry, /seat=rm-eq-seat/);

      assert.match(staleStatusOnClaude, /status skipped.*owned by another session/);
      assert.match(staleCheckoutOnClaude, /no open thread owned by launch oldA1111/);
      const claudeCard = rAfterStaleClaude.threads.find(
        (t) => t.message.labels.seat === "rm-stale-guard" && t.message.labels.closed !== "true",
      );
      assert.ok(claudeCard, "stale pane A must not close replacement Claude card");
      assert.equal(claudeCard.message.labels.runtime, undefined, "stale pane A must not stamp runtime=grok onto Claude card");
      assert.equal(claudeCard.message.labels.launch_id, undefined, "stale pane A must not stamp launch_id onto Claude card");

      assert.match(staleStatusOnYestB, /status skipped.*owned by another session/);
      const yestBOpen = rAfterStaleYestB.threads.filter(
        (t) => t.message.labels.seat === "rm-yest-b" && t.message.labels.closed !== "true",
      );
      assert.equal(yestBOpen.length, 1, "stale pane A must not roll over B's yesterday card");
      assert.equal(yestBOpen[0].message.id, yestBRoot.id);
      assert.equal(yestBOpen[0].message.labels.launch_id, "newB2222");

      assert.equal(claudeTfSurvived, true, "launch A checkout must not delete newer Claude thread file");
      assert.equal(claudeHandoffSurvived, true, "launch A checkout must not archive newer Claude handoff");
    });

    // 18d. End-to-end runtime hook lifecycle & dedupe:
    // (a) Live `seat-launch --runtime grok`:
    //     - slow Grok SessionStart (>30s) skips duplicate "checked in" reply
    //     - live SessionEnd leaves local threadFile intact and emits zero checkout reply
    //     - post-/clear SessionStart still skips duplicate check-in
    //     - missing local threadFile while remote card is active (`state=blocked`) repairs local
    //       cache via same-day guarded checkin without posting "checked in" or overwriting state
    //     - seat-launch exit owns the single "session closed" reply, archives handoff, closes port
    // (b) Antigravity slow trust prompt (>30s) skips duplicate checkin while emitting injectSteps;
    //     overnight mtime rolls over; remote+local closure (`state=off`/`closed=true`) creates one
    //     fresh open root; invalid/whitespace AGENT_KIT_LAUNCH_ID skips Board writes while keeping
    //     injectSteps intact.
    // (c) Killed-launcher recovery: dead loopback port, unrelated live port, and unrelated live PID
    //     (wrong start stamp) all recover remote thread even with missing local threadFile;
    //     malformed AND whitespace-only AGENT_KIT_LAUNCH_ID fail closed; second SessionEnd is no-op.
    // (d) Bidirectional atomic CAS races (`mock.setOnBeforeLabel`):
    //     - checkout race: launch B reclaims card before A's checkout label write -> A skips cleanly
    //     - checkin race: launch A closes card before B's takeover label write -> B opens fresh card
    const dedupeHandoffDir = join(rtHome, "dev", "handoffs", "rt-mock-repo");
    mkdirSync(dedupeHandoffDir, { recursive: true });
    const dedupeHandoff = join(dedupeHandoffDir, "rm-grok-dedupe.md");
    writeFileSync(dedupeHandoff, "# Grok dedupe handoff\n");
    const dedupeProbeLog = join(scratch, "rt-mock-grok-probe.log");
    const fakeGrokLifecycle = join(scratch, "rt-mock-grok-lifecycle.sh");
    writeFileSync(
      fakeGrokLifecycle,
      `#!/usr/bin/env bash
set -euo pipefail
# Simulate Grok taking >30s to fire SessionStart after seat-launch pre-checkin.
AGENT_KIT_CHECKIN_AT="$((AGENT_KIT_CHECKIN_AT - 120000))" GROK_HOOK_EVENT="SessionStart" \
  "$NODE_BIN" "$START_HOOK"
# Simulate Grok firing SessionEnd (e.g. /clear or pre-exit) while seat-launch is still alive.
GROK_HOOK_EVENT="SessionEnd" "$NODE_BIN" "$END_HOOK"
[ -f "$AGENT_KIT_THREAD_FILE" ] || { echo "FAIL: threadFile vanished after live SessionEnd"; exit 11; }
[ -n "\${AGENT_KIT_LAUNCHER_PORT:-}" ] || { echo "FAIL: launcher port missing"; exit 12; }
# Simulate post-/clear second SessionStart inside the same live pane.
AGENT_KIT_CHECKIN_AT="$((AGENT_KIT_CHECKIN_AT - 180000))" GROK_HOOK_EVENT="SessionStart" \
  "$NODE_BIN" "$START_HOOK"
[ -f "$AGENT_KIT_THREAD_FILE" ] || { echo "FAIL: threadFile vanished after /clear SessionStart"; exit 13; }
# Move remote card to state=blocked, then wipe local threadFile and re-run SessionStart:
# must repair local cache WITHOUT posting "checked in" or overwriting blocked -> working.
"$NODE_BIN" "$AGENT_KIT_BOARD_MJS" status blocked "waiting on owner" --seat "$AGENT_KIT_SEAT" --project rt-mock-repo >/dev/null
rm -f "$AGENT_KIT_THREAD_FILE"
AGENT_KIT_CHECKIN_AT="$((AGENT_KIT_CHECKIN_AT - 240000))" GROK_HOOK_EVENT="SessionStart" \
  "$NODE_BIN" "$START_HOOK"
[ -f "$AGENT_KIT_THREAD_FILE" ] || { echo "FAIL: threadFile not repaired after missing-cache SessionStart"; exit 14; }
REPAIRED_STATE=$("$NODE_BIN" -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).state || "")' "$AGENT_KIT_THREAD_FILE")
printf 'PORT=%s\nTF=%s\nREPAIRED_STATE=%s\nSURVIVED=yes\n' "$AGENT_KIT_LAUNCHER_PORT" "$AGENT_KIT_THREAD_FILE" "$REPAIRED_STATE" > "$PROBE_LOG"
`,
    );
    chmodSync(fakeGrokLifecycle, 0o755);
    await execFileAsync(
      process.execPath,
      [join(REPO_DIR, "scripts", "seat-launch.mjs"), "dev", "rm-grok-dedupe", "--runtime", "grok", "--cwd", rtRepo],
      {
        cwd: rtRepo,
        env: cleanSeatEnv({
          HOME: rtHome,
          BOARD_URL: boardUrl,
          BOARD_TOKEN: "test-token",
          AGENT_KIT_BOARD_MJS: BOARD_MJS,
          AGENT_KIT_GROK_BIN: fakeGrokLifecycle,
          NODE_BIN: process.execPath,
          START_HOOK: join(REPO_DIR, "hooks", "runtime-session-start.mjs"),
          END_HOOK: join(REPO_DIR, "hooks", "runtime-session-end.mjs"),
          PROBE_LOG: dedupeProbeLog,
        }),
      },
    );
    const probeText = readFileSync(dedupeProbeLog, "utf8");
    const probePort = Number((/^PORT=(.*)$/m.exec(probeText) || [])[1] || "0");
    const probeTfPath = (/^TF=(.*)$/m.exec(probeText) || [])[1] || "";
    const probeRepairedState = (/^REPAIRED_STATE=(.*)$/m.exec(probeText) || [])[1] || "";
    // Verify launcher loopback port is closed after exit.
    const launcherPortStillOpen = await new Promise((resolvePromise) => {
      if (!probePort) return resolvePromise(false);
      const sock = net.createConnection({ host: "127.0.0.1", port: probePort });
      sock.setTimeout(150, () => {
        sock.destroy();
        resolvePromise(false);
      });
      sock.on("connect", () => {
        sock.destroy();
        resolvePromise(true);
      });
      sock.on("error", () => resolvePromise(false));
    });
    const dedupeRoots = [...mock.messages.values()].filter(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-grok-dedupe" && !m.re,
    );
    const dedupeRoot = dedupeRoots[0];
    const dedupeReplies = dedupeRoot
      ? [...mock.messages.values()].filter((m) => m.channel === rtChan && m.re === dedupeRoot.id)
      : [];

    // (b) Antigravity slow trust prompt (>30s stale same-day) skips duplicate checkin;
    // overnight mtime triggers rollover re-checkin; remote+local closure creates one fresh open
    // root; malformed/whitespace AGENT_KIT_LAUNCH_ID skips Board writes while keeping injectSteps.
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-agy-trust",
      "--role",
      "review",
      "--runtime",
      "gemini",
      "--launch-id",
      "launchT444",
      "--project",
      "rt-mock-repo",
    ]);
    const agyTrustTf = join(rtHome, "dev", "handoffs", "rt-mock-repo", "board", "rm-agy-trust.json");
    const agyTrustRoot = [...mock.messages.values()].find(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-agy-trust" && !m.re,
    );
    const agyRepliesBefore = [...mock.messages.values()].filter(
      (m) => m.channel === rtChan && m.re === agyTrustRoot.id,
    ).length;
    const { stdout: agyTrustOut } = await execFileAsync(
      process.execPath,
      [join(REPO_DIR, "hooks", "runtime-session-start.mjs")],
      {
        cwd: rtRepo,
        env: cleanSeatEnv({
          HOME: rtHome,
          BOARD_URL: boardUrl,
          BOARD_TOKEN: "test-token",
          AGENT_KIT_BOARD_MJS: BOARD_MJS,
          AGENT_KIT_SEAT: "rm-agy-trust",
          AGENT_KIT_ROLE: "review",
          AGENT_KIT_RUNTIME: "gemini",
          AGENT_KIT_LAUNCH_ID: "launchT444",
          AGENT_KIT_CHECKIN_AT: String(Date.now() - 300_000),
          AGENT_KIT_THREAD_FILE: agyTrustTf,
        }),
      },
    );
    const agyRepliesAfter = [...mock.messages.values()].filter(
      (m) => m.channel === rtChan && m.re === agyTrustRoot.id,
    ).length;

    // Backdate threadFile mtime + root createdAt to yesterday -> SessionStart must roll over!
    const yesterday = new Date(Date.now() - 36 * 3_600_000);
    utimesSync(agyTrustTf, yesterday, yesterday);
    agyTrustRoot.createdAt = yesterday.toISOString();
    await execFileAsync(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-start.mjs")], {
      cwd: rtRepo,
      env: cleanSeatEnv({
        HOME: rtHome,
        BOARD_URL: boardUrl,
        BOARD_TOKEN: "test-token",
        AGENT_KIT_BOARD_MJS: BOARD_MJS,
        AGENT_KIT_SEAT: "rm-agy-trust",
        AGENT_KIT_ROLE: "review",
        AGENT_KIT_RUNTIME: "gemini",
        AGENT_KIT_LAUNCH_ID: "launchT444",
        AGENT_KIT_CHECKIN_AT: String(Date.now() - 36 * 3_600_000),
        AGENT_KIT_THREAD_FILE: agyTrustTf,
      }),
    });
    const agyRootsAfterOvernight = [...mock.messages.values()].filter(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-agy-trust" && !m.re,
    );

    // Remote + local state=off/closed must NOT suppress SessionStart -> creates one fresh open root.
    const agyOffTf = JSON.parse(readFileSync(agyTrustTf, "utf8"));
    writeFileSync(agyTrustTf, JSON.stringify({ ...agyOffTf, state: "off" }));
    const agyFreshRoot = agyRootsAfterOvernight.find((m) => m.labels?.closed !== "true");
    agyFreshRoot.labels.state = "off";
    agyFreshRoot.labels.closed = "true";
    await execFileAsync(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-start.mjs")], {
      cwd: rtRepo,
      env: cleanSeatEnv({
        HOME: rtHome,
        BOARD_URL: boardUrl,
        BOARD_TOKEN: "test-token",
        AGENT_KIT_BOARD_MJS: BOARD_MJS,
        AGENT_KIT_SEAT: "rm-agy-trust",
        AGENT_KIT_ROLE: "review",
        AGENT_KIT_RUNTIME: "gemini",
        AGENT_KIT_LAUNCH_ID: "launchT444",
        AGENT_KIT_CHECKIN_AT: String(Date.now() - 300_000),
        AGENT_KIT_THREAD_FILE: agyTrustTf,
      }),
    });
    const agyOpenRootsAfterOff = [...mock.messages.values()].filter(
      (m) =>
        m.channel === rtChan &&
        m.labels?.seat === "rm-agy-trust" &&
        !m.re &&
        m.labels?.closed !== "true" &&
        m.labels?.state !== "off",
    );

    // Malformed & whitespace-only AGENT_KIT_LAUNCH_ID in runtime-session-start must skip Board
    // writes while preserving Antigravity injectSteps output.
    const { stdout: agyBadLaunchOut } = await execFileAsync(
      process.execPath,
      [join(REPO_DIR, "hooks", "runtime-session-start.mjs")],
      {
        cwd: rtRepo,
        env: cleanSeatEnv({
          HOME: rtHome,
          BOARD_URL: boardUrl,
          BOARD_TOKEN: "test-token",
          AGENT_KIT_BOARD_MJS: BOARD_MJS,
          AGENT_KIT_SEAT: "rm-agy-badid",
          AGENT_KIT_ROLE: "review",
          AGENT_KIT_RUNTIME: "gemini",
          AGENT_KIT_LAUNCH_ID: "   ",
        }),
      },
    );
    const agyBadIdRoots = [...mock.messages.values()].filter(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-agy-badid" && !m.re,
    );

    // (c) Killed-launcher recovery + port/PID-reuse immunity + malformed/whitespace fail-closed.
    // Find an unused loopback port (bind and immediately close) to simulate a SIGKILLed launcher.
    const deadPort = await new Promise((resolvePromise, rejectPromise) => {
      const s = net.createServer();
      s.on("error", rejectPromise);
      s.listen({ host: "127.0.0.1", port: 0 }, () => {
        const p = s.address().port;
        s.close(() => resolvePromise(p));
      });
    });
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-dead-launcher",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "launchD555",
      "--project",
      "rt-mock-repo",
    ]);
    const deadTf = join(rtHome, "dev", "handoffs", "rt-mock-repo", "board", "rm-dead-launcher.json");
    rmSync(deadTf, { force: true });
    // Malformed AND whitespace-only launch IDs must both fail closed.
    for (const badId of ["bad id!", "   "]) {
      await execFileAsync(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-end.mjs")], {
        cwd: rtRepo,
        env: cleanSeatEnv({
          HOME: rtHome,
          BOARD_URL: boardUrl,
          BOARD_TOKEN: "test-token",
          AGENT_KIT_BOARD_MJS: BOARD_MJS,
          AGENT_KIT_SEAT: "rm-dead-launcher",
          AGENT_KIT_ROLE: "dev",
          AGENT_KIT_RUNTIME: "grok",
          AGENT_KIT_LAUNCH_ID: badId,
          AGENT_KIT_LAUNCHER_PORT: String(deadPort),
          GROK_HOOK_EVENT: "SessionEnd",
        }),
      });
    }
    const deadRootAfterBadId = [...mock.messages.values()].find(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-dead-launcher" && !m.re,
    );
    const stayedOpenOnBadId = deadRootAfterBadId.labels.closed !== "true";
    // Valid launch ID with dead launcher port + missing threadFile closes remote thread cleanly.
    await execFileAsync(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-end.mjs")], {
      cwd: rtRepo,
      env: cleanSeatEnv({
        HOME: rtHome,
        BOARD_URL: boardUrl,
        BOARD_TOKEN: "test-token",
        AGENT_KIT_BOARD_MJS: BOARD_MJS,
        AGENT_KIT_SEAT: "rm-dead-launcher",
        AGENT_KIT_ROLE: "dev",
        AGENT_KIT_RUNTIME: "grok",
        AGENT_KIT_LAUNCH_ID: "launchD555",
        AGENT_KIT_LAUNCHER_PORT: String(deadPort),
        AGENT_KIT_THREAD_FILE: deadTf,
        GROK_HOOK_EVENT: "SessionEnd",
      }),
    });
    const deadRoot = [...mock.messages.values()].find(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-dead-launcher" && !m.re,
    );
    const deadRepliesAfterFallback = [...mock.messages.values()].filter(
      (m) => m.channel === rtChan && m.re === deadRoot.id,
    ).length;
    // Second async SessionEnd after remote closure must be a clean no-op.
    await execFileAsync(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-end.mjs")], {
      cwd: rtRepo,
      env: cleanSeatEnv({
        HOME: rtHome,
        BOARD_URL: boardUrl,
        BOARD_TOKEN: "test-token",
        AGENT_KIT_BOARD_MJS: BOARD_MJS,
        AGENT_KIT_SEAT: "rm-dead-launcher",
        AGENT_KIT_ROLE: "dev",
        AGENT_KIT_RUNTIME: "grok",
        AGENT_KIT_LAUNCH_ID: "launchD555",
        AGENT_KIT_LAUNCHER_PORT: String(deadPort),
        AGENT_KIT_THREAD_FILE: deadTf,
        GROK_HOOK_EVENT: "SessionEnd",
      }),
    });
    const deadRepliesAfterSecond = [...mock.messages.values()].filter(
      (m) => m.channel === rtChan && m.re === deadRoot.id,
    ).length;

    // Unrelated live server reusing the port (wrong banner) must NOT suppress fallback checkout.
    const impostorServer = net.createServer((sock) => sock.end("not-the-launch-id\n"));
    const impostorPort = await new Promise((resolvePromise, rejectPromise) => {
      impostorServer.on("error", rejectPromise);
      impostorServer.listen({ host: "127.0.0.1", port: 0 }, () => resolvePromise(impostorServer.address().port));
    });
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-reused-port",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "launchP777",
      "--project",
      "rt-mock-repo",
    ]);
    try {
      await execFileAsync(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-end.mjs")], {
        cwd: rtRepo,
        env: cleanSeatEnv({
          HOME: rtHome,
          BOARD_URL: boardUrl,
          BOARD_TOKEN: "test-token",
          AGENT_KIT_BOARD_MJS: BOARD_MJS,
          AGENT_KIT_SEAT: "rm-reused-port",
          AGENT_KIT_ROLE: "dev",
          AGENT_KIT_RUNTIME: "grok",
          AGENT_KIT_LAUNCH_ID: "launchP777",
          AGENT_KIT_LAUNCHER_PORT: String(impostorPort),
          GROK_HOOK_EVENT: "SessionEnd",
        }),
      });
    } finally {
      await new Promise((r) => impostorServer.close(r));
    }
    const reusedPortRoot = [...mock.messages.values()].find(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-reused-port" && !m.re,
    );

    // Unrelated live PID (wrong AGENT_KIT_LAUNCHER_START, no port) must NOT suppress fallback checkout.
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-reused-pid",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "launchR666",
      "--project",
      "rt-mock-repo",
    ]);
    await execFileAsync(process.execPath, [join(REPO_DIR, "hooks", "runtime-session-end.mjs")], {
      cwd: rtRepo,
      env: cleanSeatEnv({
        HOME: rtHome,
        BOARD_URL: boardUrl,
        BOARD_TOKEN: "test-token",
        AGENT_KIT_BOARD_MJS: BOARD_MJS,
        AGENT_KIT_SEAT: "rm-reused-pid",
        AGENT_KIT_ROLE: "dev",
        AGENT_KIT_RUNTIME: "grok",
        AGENT_KIT_LAUNCH_ID: "launchR666",
        AGENT_KIT_LAUNCHER_PID: String(process.pid),
        AGENT_KIT_LAUNCHER_START: "Thu Jan  1 00:00:00 1970",
        GROK_HOOK_EVENT: "SessionEnd",
      }),
    });
    const reusedPidRoot = [...mock.messages.values()].find(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-reused-pid" && !m.re,
    );

    // (d) Bidirectional atomic CAS races:
    // (d1) Checkout race: launch B reclaims card right before launch A's checkout label write.
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-cas-race",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "launchA001",
      "--project",
      "rt-mock-repo",
    ]);
    const casRoot = [...mock.messages.values()].find(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-cas-race" && !m.re,
    );
    mock.setOnBeforeLabel(({ msg }) => {
      if (msg.id === casRoot.id) {
        msg.labels.launch_id = "launchB002";
      }
    });
    const casCheckoutOut = await runBoard(rtHome, [
      "checkout",
      "stale A closing",
      "--if-open",
      "--seat",
      "rm-cas-race",
      "--expect-launch",
      "launchA001",
      "--project",
      "rt-mock-repo",
    ]);
    const casReplies = [...mock.messages.values()].filter((m) => m.channel === rtChan && m.re === casRoot.id);

    // (d2) Reverse checkin race: launch A closes card right before launch B's takeover label write.
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-cas-checkin",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "launchA100",
      "--project",
      "rt-mock-repo",
    ]);
    const casCheckinOldRoot = [...mock.messages.values()].find(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-cas-checkin" && !m.re,
    );
    mock.setOnBeforeLabel(({ msg }) => {
      if (msg.id === casCheckinOldRoot.id) {
        msg.labels.state = "off";
        msg.labels.closed = "true";
      }
    });
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-cas-checkin",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "launchB200",
      "--project",
      "rt-mock-repo",
    ]);
    const casCheckinRoots = [...mock.messages.values()].filter(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-cas-checkin" && !m.re,
    );
    const casCheckinFreshRoot = casCheckinRoots.find((m) => m.id !== casCheckinOldRoot.id);

    // (d3) Competing open checkin race: launch B takes over card before launch C's non-guarded
    // checkin label write -> C gets 409, skips without replying, editing, or rewriting local cache.
    await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-cas-compete",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "launchA300",
      "--project",
      "rt-mock-repo",
    ]);
    const casCompeteRoot = [...mock.messages.values()].find(
      (m) => m.channel === rtChan && m.labels?.seat === "rm-cas-compete" && !m.re,
    );
    const casCompeteTf = join(rtHome, "dev", "handoffs", "rt-mock-repo", "board", "rm-cas-compete.json");
    rmSync(casCompeteTf, { force: true });
    mock.setOnBeforeLabel(({ msg }) => {
      if (msg.id === casCompeteRoot.id) {
        msg.labels.launch_id = "launchB400";
        msg.text = "winner B card text";
      }
    });
    const casCompeteOut = await runBoard(rtHome, [
      "checkin",
      "--seat",
      "rm-cas-compete",
      "--role",
      "dev",
      "--runtime",
      "grok",
      "--launch-id",
      "launchC500",
      "--project",
      "rt-mock-repo",
      "--json",
    ]);
    const casCompeteJson = JSON.parse(casCompeteOut.trim());
    const casCompeteReplies = [...mock.messages.values()].filter(
      (m) => m.channel === rtChan && m.re === casCompeteRoot.id,
    );

    check("runtime hooks deduplicate slow startup/trust prompts, repair missing cache without overwriting state, recover killed launchers, and guard checkin/checkout with bidirectional CAS", () => {
      assert.match(probeText, /SURVIVED=yes/, "threadFile must survive live SessionEnd and /clear SessionStart");
      assert.equal(probeRepairedState, "blocked", "missing-cache same-launch SessionStart must repair local cache and preserve blocked state");
      assert.equal(launcherPortStillOpen, false, "seat-launch must close its loopback liveness port on exit");
      assert.equal(existsSync(probeTfPath), false, "seat-launch exit checkout must remove threadFile");
      assert.equal(existsSync(dedupeHandoff), false, "seat-launch exit checkout must archive local handoff");
      assert.equal(dedupeRoots.length, 1, "rm-grok-dedupe must have exactly one root card");
      assert.equal(dedupeRoot.labels.state, "off");
      assert.equal(dedupeRoot.labels.closed, "true");
      assert.equal(dedupeRoot.labels.runtime, "grok");
      const checkinReplies = dedupeReplies.filter((m) => /checked in/i.test(m.text));
      const closedReplies = dedupeReplies.filter((m) => /session closed/i.test(m.text));
      assert.equal(checkinReplies.length, 0, "slow Grok SessionStart, /clear, and missing-cache repair must not post duplicate checked-in replies");
      assert.equal(closedReplies.length, 1, "live seat-launch + Grok SessionEnd must emit exactly one session-closed reply");

      const parsedAgy = JSON.parse(agyTrustOut);
      assert.match(parsedAgy?.injectSteps?.[0]?.systemMessage?.systemMessage || "", /rm-agy-trust/);
      assert.equal(agyRepliesAfter, agyRepliesBefore, "slow Antigravity SessionStart after trust prompt must not post a duplicate checked-in reply");
      assert.equal(agyRootsAfterOvernight.length, 2, "overnight mtime must allow next-day rollover check-in");
      assert.equal(agyOpenRootsAfterOff.length, 1, "remote+local state=off must trigger SessionStart to create one fresh open root");
      const parsedBadAgy = JSON.parse(agyBadLaunchOut);
      assert.match(parsedBadAgy?.injectSteps?.[0]?.systemMessage?.systemMessage || "", /rm-agy-badid/);
      assert.equal(agyBadIdRoots.length, 0, "whitespace/malformed AGENT_KIT_LAUNCH_ID in runtime-session-start must skip Board writes while keeping injectSteps");

      assert.equal(stayedOpenOnBadId, true, "malformed or whitespace-only AGENT_KIT_LAUNCH_ID in runtime-session-end must fail closed");
      assert.equal(deadRoot.labels.state, "off", "dead launcher port must fall back to remote SessionEnd checkout even when local threadFile is missing");
      assert.equal(deadRoot.labels.closed, "true");
      assert.equal(deadRepliesAfterFallback, 1);
      assert.equal(deadRepliesAfterSecond, 1, "late SessionEnd after remote closure must be a no-op");
      assert.equal(reusedPortRoot.labels.closed, "true", "unrelated live server reusing launcher port must not suppress fallback SessionEnd checkout");
      assert.equal(reusedPidRoot.labels.closed, "true", "unrelated live PID with mismatched start stamp must not suppress fallback SessionEnd checkout");

      assert.match(casCheckoutOut, /already closed or reclaimed by another session; skipping checkout/);
      assert.equal(casRoot.labels.launch_id, "launchB002", "atomic CAS checkout must leave launch B in control");
      assert.equal(casRoot.labels.closed, undefined, "atomic CAS checkout must not close launch B's card");
      assert.equal(casReplies.length, 0, "lost CAS checkout must not post a spurious session-closed reply");

      assert.equal(casCheckinOldRoot.labels.closed, "true", "reverse CAS checkin race must leave A's freshly closed card closed");
      assert.equal(casCheckinOldRoot.labels.state, "off", "reverse CAS checkin race must not overwrite A's closed card back to working");
      assert.ok(casCheckinFreshRoot, "reverse CAS checkin race must create a fresh open root for launch B");
      assert.equal(casCheckinFreshRoot.labels.launch_id, "launchB200");
      assert.equal(casCheckinFreshRoot.labels.state, "working");

      assert.equal(casCompeteJson.ok, false, "losing competing checkin must report ok: false");
      assert.equal(casCompeteJson.skipped, true, "losing competing checkin must report skipped: true");
      assert.equal(casCompeteRoot.labels.launch_id, "launchB400", "losing competing checkin must leave winner B in control");
      assert.equal(casCompeteRoot.text, "winner B card text", "losing competing checkin must not edit winner B's card");
      assert.equal(casCompeteReplies.length, 0, "losing competing checkin must not post a spurious checked-in reply");
      assert.equal(existsSync(casCompeteTf), false, "losing competing checkin must not write stale local threadFile");
    });
  }

  // 18g. seat-launch.mjs forwards unset BOARD_SCOPE / BOARD_URL / BOARD_NAME from ~/.claude/settings.json
  // to non-Claude runtimes without leaking secrets or overriding explicit shell env / --no-board.
  {
    const { buildLaunchPlan, readClaudeSettingsBoardEnv } = await import(
      pathToFileURL(join(REPO_DIR, "scripts", "seat-launch.mjs")).href
    );
    const fwdHome = join(scratch, "fwd-home");
    const fwdRepo = join(scratch, "fwd-repo");
    mkdirSync(join(fwdHome, ".claude"), { recursive: true });
    mkdirSync(fwdRepo, { recursive: true });
    await execFileAsync("git", ["init", "-q"], { cwd: fwdRepo });

    writeFileSync(
      join(fwdHome, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          BOARD_SCOPE: "acme-team",
          BOARD_URL: boardUrl,
          BOARD_NAME: "ops-board",
          BOARD_TOKEN: "secret-should-never-forward",
          UNRELATED_KEY: "ignore-me",
        },
      }),
    );

    const baseEnv = { HOME: fwdHome };
    const agyPlan = buildLaunchPlan(["review", "fr-review", "--agy", "--cwd", fwdRepo], baseEnv);
    const grokPlan = buildLaunchPlan(["dev", "fr-dev", "--grok", "--cwd", fwdRepo], baseEnv);
    const claudePlan = buildLaunchPlan(["dev", "fr-claude", "--cwd", fwdRepo], baseEnv);
    const noBoardPlan = buildLaunchPlan(["review", "fr-nb", "--agy", "--no-board", "--cwd", fwdRepo], baseEnv);
    const shellUrlPlan = buildLaunchPlan(["review", "fr-override", "--agy", "--cwd", fwdRepo], {
      HOME: fwdHome,
      BOARD_URL: "http://127.0.0.1:9999",
    });
    const shellScopePlan = buildLaunchPlan(["dev", "fr-scope", "--grok", "--cwd", fwdRepo], {
      HOME: fwdHome,
      BOARD_SCOPE: "other-team",
    });

    // Shell BOARD_NAME alone must NOT import a conflicting Vercel settings BOARD_URL
    // (which would silently override BOARD_NAME in buildHostedBoardOptions), while still
    // retaining compatible BOARD_SCOPE.
    const nameConflictHome = join(scratch, "fwd-name-home");
    mkdirSync(join(nameConflictHome, ".claude"), { recursive: true });
    writeFileSync(
      join(nameConflictHome, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          BOARD_SCOPE: "acme-team",
          BOARD_URL: "https://api.vercel.com/v1/messageboard/boards/other?teamId=acme-team",
          BOARD_NAME: "settings-board",
        },
      }),
    );
    const shellNamePlan = buildLaunchPlan(["review", "fr-name", "--agy", "--cwd", fwdRepo], {
      HOME: nameConflictHome,
      BOARD_NAME: "chosen",
    });
    const effectiveHostedForShellName = buildHostedBoardOptions({
      rawUrl: shellNamePlan.env.BOARD_URL || "",
      boardScope: shellNamePlan.env.BOARD_SCOPE || "",
      boardName: "chosen",
      inGhActions: true,
    });

    // Reject URLs containing credentials, non-http(s) schemes, control chars, or invalid JSON.
    const badHome = join(scratch, "fwd-bad-home");
    mkdirSync(join(badHome, ".claude"), { recursive: true });
    writeFileSync(
      join(badHome, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          BOARD_URL: "https://user:pass@api.example.com/board",
          BOARD_SCOPE: "bad\nscope",
          BOARD_NAME: "clean-name",
        },
      }),
    );
    const badFiltered = readClaudeSettingsBoardEnv({ HOME: badHome });

    const brokenHome = join(scratch, "fwd-broken-home");
    mkdirSync(join(brokenHome, ".claude"), { recursive: true });
    writeFileSync(join(brokenHome, ".claude", "settings.json"), "{broken json");
    const brokenFiltered = readClaudeSettingsBoardEnv({ HOME: brokenHome });

    // End-to-end launch: fake agy receives BOARD_URL + BOARD_SCOPE from ~/.claude/settings.json
    // and seat-launch pre-launch checkin + exit checkout hit mock Board cleanly with no shell BOARD_*.
    const e2eHome = join(scratch, "fwd-e2e-home");
    mkdirSync(join(e2eHome, ".claude"), { recursive: true });
    writeFileSync(
      join(e2eHome, ".claude", "settings.json"),
      JSON.stringify({
        env: {
          BOARD_SCOPE: "acme-team",
          BOARD_URL: boardUrl,
          BOARD_TOKEN: "secret-should-never-forward",
        },
      }),
    );
    const e2eBin = join(scratch, "fake-agy-fwd.sh");
    const e2eLog = join(scratch, "fake-agy-fwd.log");
    writeFileSync(
      e2eBin,
      `#!/usr/bin/env bash
printf 'SCOPE=%s\nURL=%s\nTOKEN=%s\n' "\${BOARD_SCOPE:-}" "\${BOARD_URL:-}" "\${BOARD_TOKEN:-}" > "$FAKE_FWD_LOG"
`,
    );
    chmodSync(e2eBin, 0o755);
    const e2eEnv = cleanSeatEnv({
      HOME: e2eHome,
      BOARD_TOKEN: "shell-test-token",
      AGENT_KIT_BOARD_MJS: BOARD_MJS,
      AGENT_KIT_AGY_BIN: e2eBin,
      FAKE_FWD_LOG: e2eLog,
    });
    delete e2eEnv.BOARD_URL;
    delete e2eEnv.BOARD_SCOPE;
    delete e2eEnv.BOARD_NAME;
    const { stderr: e2eStderr } = await execFileAsync(
      process.execPath,
      [join(REPO_DIR, "scripts", "seat-launch.mjs"), "review", "fr-e2e", "--agy", "--cwd", fwdRepo],
      { env: e2eEnv },
    );
    const e2eEnvOut = readFileSync(e2eLog, "utf8");
    const e2eRoot = [...mock.messages.values()].find(
      (m) => m.channel === "fwd-repo/status" && m.labels?.seat === "fr-e2e" && !m.re,
    );

    // Also confirm a child launched with Board ENABLED and NO shell BOARD_TOKEN forwards
    // BOARD_SCOPE + BOARD_URL while never inheriting settings.json's BOARD_TOKEN.
    const e2eNoTokLog = join(scratch, "fake-agy-notok.log");
    const e2eNoTokEnv = cleanSeatEnv({
      HOME: e2eHome,
      AGENT_KIT_BOARD_MJS: BOARD_MJS,
      AGENT_KIT_AGY_BIN: e2eBin,
      FAKE_FWD_LOG: e2eNoTokLog,
    });
    delete e2eNoTokEnv.BOARD_URL;
    delete e2eNoTokEnv.BOARD_SCOPE;
    delete e2eNoTokEnv.BOARD_NAME;
    delete e2eNoTokEnv.BOARD_TOKEN;
    await execFileAsync(
      process.execPath,
      [join(REPO_DIR, "scripts", "seat-launch.mjs"), "review", "fr-notok", "--agy", "--cwd", fwdRepo],
      { env: e2eNoTokEnv },
    );
    const e2eNoTokOut = readFileSync(e2eNoTokLog, "utf8");

    check("seat-launch forwards unset BOARD_SCOPE/BOARD_URL/BOARD_NAME from ~/.claude/settings.json safely", () => {
      assert.equal(agyPlan.env.BOARD_SCOPE, "acme-team");
      assert.equal(agyPlan.env.BOARD_URL, boardUrl);
      assert.equal(agyPlan.env.BOARD_NAME, "ops-board");
      assert.equal(agyPlan.env.BOARD_TOKEN, undefined, "must never forward BOARD_TOKEN");
      assert.equal(agyPlan.env.UNRELATED_KEY, undefined, "must never forward unrelated env keys");

      assert.equal(grokPlan.env.BOARD_SCOPE, "acme-team");
      assert.equal(grokPlan.env.BOARD_URL, boardUrl);
      assert.equal(grokPlan.env.BOARD_TOKEN, undefined);

      assert.equal(claudePlan.env.BOARD_SCOPE, undefined, "Claude reads settings.json natively");
      assert.equal(claudePlan.env.BOARD_URL, undefined);

      assert.equal(noBoardPlan.env.BOARD_SCOPE, undefined, "--no-board must suppress forwarding");
      assert.equal(noBoardPlan.env.BOARD_URL, undefined);

      assert.equal(shellUrlPlan.env.BOARD_SCOPE, undefined, "explicit shell BOARD_URL must not mix settings BOARD_SCOPE");
      assert.equal(shellUrlPlan.env.BOARD_URL, undefined);
      assert.equal(shellUrlPlan.env.BOARD_NAME, undefined);
      assert.equal(shellScopePlan.env.BOARD_URL, undefined, "explicit shell BOARD_SCOPE must not be overridden by settings BOARD_URL");
      assert.equal(shellScopePlan.env.BOARD_SCOPE, undefined);

      assert.equal(shellNamePlan.env.BOARD_URL, undefined, "explicit shell BOARD_NAME must suppress settings BOARD_URL");
      assert.equal(shellNamePlan.env.BOARD_NAME, undefined, "explicit shell BOARD_NAME must not be overwritten");
      assert.equal(shellNamePlan.env.BOARD_SCOPE, "acme-team", "explicit shell BOARD_NAME retains compatible BOARD_SCOPE");
      assert.deepEqual(effectiveHostedForShellName.opts, { team: "acme-team", name: "chosen" });

      assert.deepEqual(badFiltered, { BOARD_NAME: "clean-name" }, "credentialed BOARD_URL and control-char values must be dropped");
      assert.deepEqual(brokenFiltered, {}, "invalid JSON settings.json must fail open");

      assert.match(e2eEnvOut, /SCOPE=acme-team/);
      assert.match(e2eEnvOut, new RegExp(`URL=${boardUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      assert.match(e2eEnvOut, /TOKEN=shell-test-token/);
      assert.doesNotMatch(e2eEnvOut, /secret-should-never-forward/);
      assert.match(e2eNoTokOut, /SCOPE=acme-team/);
      assert.match(e2eNoTokOut, new RegExp(`URL=${boardUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
      assert.match(e2eNoTokOut, /TOKEN=\n/);
      assert.equal(e2eStderr.trim(), "", "forwarded BOARD_URL/BOARD_SCOPE should produce clean stderr");
      assert.ok(e2eRoot, "forwarded BOARD_URL must let pre-launch checkin reach mock Board");
      assert.equal(e2eRoot.labels.runtime, "gemini");
      assert.equal(e2eRoot.labels.closed, "true", "exit trap checkout must also use forwarded BOARD_URL");
    });
  }

  // 18b. Paused state lifecycle (working -> paused -> fresh-home checkin resume -> working),
  // 7-day sweep retention (not 24h done sweep), invalid-state hint, and launcher prime prompt.
  {
    const pauseHomeA = join(scratch, "pause-home-a");
    const pauseHomeB = join(scratch, "pause-home-b");
    mkdirSync(pauseHomeA, { recursive: true });
    mkdirSync(pauseHomeB, { recursive: true });
    const pauseChan = "pause-repo/status";

    await runBoard(pauseHomeA, ["checkin", "--seat", "pr-dev", "--channel", pauseChan, "--role", "dev"]);
    await runBoard(
      pauseHomeA,
      ["status", "paused", "Paused for travel", "--seat", "pr-dev", "--channel", pauseChan, "--role", "dev"],
    );
    const pausedRead = JSON.parse(
      await runBoard(pauseHomeA, ["read", "--channel", pauseChan, "--limit", "10", "--json"]),
    );

    await runBoard(
      pauseHomeA,
      ["status", "working", "Resumed in place", "--seat", "pr-dev", "--channel", pauseChan, "--role", "dev"],
    );
    const resumedInPlaceRead = JSON.parse(
      await runBoard(pauseHomeA, ["read", "--channel", pauseChan, "--limit", "10", "--json"]),
    );
    await runBoard(
      pauseHomeA,
      ["status", "paused", "Paused before moving", "--seat", "pr-dev", "--channel", pauseChan, "--role", "dev"],
    );

    // Fresh home (no local cache) checking in must find and resume the open state=paused thread via OPEN_STATES.
    const resumeCheckinOut = await runBoard(
      pauseHomeB,
      ["checkin", "--seat", "pr-dev", "--channel", pauseChan, "--role", "dev"],
    );
    const afterResumeCheckin = JSON.parse(
      await runBoard(pauseHomeB, ["read", "--channel", pauseChan, "--limit", "10", "--json"]),
    );
    const invalidStateOut = await runBoard(
      pauseHomeB,
      ["status", "bogus", "nope", "--seat", "pr-dev", "--channel", pauseChan, "--role", "dev"],
    );

    const { buildPrimePrompt } = await import(pathToFileURL(join(REPO_DIR, "scripts", "seat-launch.mjs")).href);
    const primePrompt = buildPrimePrompt({ role: "dev", seat: "pr-dev", runtime: "gemini" });

    check("paused state transitions, OPEN_STATES resume, 7d sweep retention, and prime prompt work end-to-end", () => {
      const pausedThreads = pausedRead.threads.filter((t) => t.message.labels.seat === "pr-dev");
      assert.equal(pausedThreads.length, 1);
      assert.equal(pausedThreads[0].message.labels.state, "paused");
      assert.match(pausedThreads[0].message.text, /paused.*Paused for travel/);

      const inPlaceThreads = resumedInPlaceRead.threads.filter((t) => t.message.labels.seat === "pr-dev");
      assert.equal(inPlaceThreads.length, 1);
      assert.equal(inPlaceThreads[0].message.id, pausedThreads[0].message.id);
      assert.equal(inPlaceThreads[0].message.labels.state, "working");
      assert.match(inPlaceThreads[0].message.text, /working.*Resumed in place/);

      assert.match(resumeCheckinOut, /resumed/i);
      const afterCheckinThreads = afterResumeCheckin.threads.filter((t) => t.message.labels.seat === "pr-dev");
      assert.equal(afterCheckinThreads.length, 1, "checkin on fresh home must resume existing paused thread");
      assert.equal(afterCheckinThreads[0].message.id, pausedThreads[0].message.id);
      assert.equal(afterCheckinThreads[0].message.labels.state, "working", "checkin resumes a paused seat back to working");

      assert.match(invalidStateOut, /\bpaused\b/, "invalid state hint must list paused");
      assert.match(primePrompt, /<working\|paused\|blocked\|done>/, "seat-launch prime prompt must include paused");

      const nowMs = Date.parse("2026-12-16T18:00:00Z");
      const isoAgo = (ms) => new Date(nowMs - ms).toISOString();
      const pauseSweep = evaluateSweepCandidates(
        [
          {
            message: { id: "t_p_30h", labels: { seat: "paused-30h", state: "paused" }, createdAt: isoAgo(30 * 3_600_000) },
            last: null,
          },
          {
            message: { id: "t_p_8d", labels: { seat: "paused-8d", state: "paused" }, createdAt: isoAgo(8 * 86_400_000) },
            last: null,
          },
        ],
        { nowMs },
      );
      assert.deepEqual(pauseSweep.kept.map((c) => c.seat), ["paused-30h"], "paused seat at 30h must not use 24h done sweep");
      assert.deepEqual(pauseSweep.candidates.map((c) => c.seat), ["paused-8d"], "paused seat at 8d must sweep under 7d open window");
      assert.equal(pauseSweep.candidates[0].reason, "inactive_expired");
    });
  }

  // 19. Real @vercel/board/backend-local SQLite server tests (runs on Node >= 22.18, including CI + macOS).
  const hasNodeSqlite = Boolean(process.getBuiltinModule?.("node:sqlite")?.DatabaseSync);
  if (hasNodeSqlite) {
    const sdkRoot =
      process.env.AGENT_KIT_BOARD_LIB ||
      join(REPO_DIR, "scripts", "board-runtime");
    const { board: sdkBoard } = await import(
      pathToFileURL(join(sdkRoot, "node_modules", "@vercel", "board", "dist", "index.node.mjs")).href
    );
    const { local: sdkLocal } = await import(
      pathToFileURL(join(sdkRoot, "node_modules", "@vercel", "board", "dist", "backend-local.mjs")).href
    );
    const sqlDataDir = join(scratch, "sql-board-data");
    mkdirSync(sqlDataDir, { recursive: true });
    const localBackend = sdkLocal({ dir: sqlDataDir });
    const localBoard = sdkBoard({
      backend: localBackend,
      authenticate: () => ({ id: "test:user:tester", kind: "person", handle: "tester" }),
    });

    const localHttp = http.createServer(async (req, res) => {
      const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
      const bodyChunks = [];
      for await (const c of req) bodyChunks.push(c);
      const rawBody = Buffer.concat(bodyChunks);
      const webReq = new Request(url, {
        method: req.method,
        headers: req.headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : rawBody,
      });
      const webRes = await localBoard.fetch(webReq);
      res.statusCode = webRes.status;
      for (const [k, v] of webRes.headers.entries()) res.setHeader(k, v);
      res.end(Buffer.from(await webRes.arrayBuffer()));
    });
    await new Promise((r) => localHttp.listen(0, "127.0.0.1", r));
    const localUrl = `http://127.0.0.1:${localHttp.address().port}`;
    const sqlHomeA = join(scratch, "sql-home-a");
    const sqlHomeB = join(scratch, "sql-home-b");
    mkdirSync(sqlHomeA, { recursive: true });
    mkdirSync(sqlHomeB, { recursive: true });

    try {
      const sqlInA = await runBoard(sqlHomeA, ["checkin", "--seat", "sql-dev", "--project", "My.App", "--role", "dev"], { BOARD_URL: localUrl });
      assert.match(sqlInA, /checked in on my-app\/status/, `SQLite checkin A failed: ${sqlInA}`);
      const r1 = await runBoard(sqlHomeB, ["checkin", "--seat", "sql-dev", "--project", "My.App", "--role", "dev"], { BOARD_URL: localUrl });
      const sqlThreadA = JSON.parse(readFileSync(join(sqlHomeA, "dev", "handoffs", "My.App", "board", "sql-dev.json"), "utf8")).thread;

      // Real SQLite handoff upload & download across homes.
      const sqlHandoffA = join(sqlHomeA, "dev", "handoffs", "My.App", "sql-dev.md");
      mkdirSync(dirname(sqlHandoffA), { recursive: true });
      writeFileSync(sqlHandoffA, "# SQLite Handoff\nreal backend-local attachment\n", "utf8");
      const pushSql = await runBoard(sqlHomeA, ["status", "handoff", "sqlite handoff", "--attach", sqlHandoffA, "--seat", "sql-dev", "--project", "My.App", "--role", "dev"], { BOARD_URL: localUrl });
      assert.match(pushSql, /handoff posted/, `SQLite handoff status failed: ${pushSql}`);
      const fetchSql = await runBoard(sqlHomeB, ["fetch-handoff", "--seat", "sql-dev", "--project", "My.App"], { BOARD_URL: localUrl });
      assert.match(fetchSql, /fetched the handoff/, `SQLite fetch-handoff failed: ${fetchSql}`);
      const sqlHandoffB = readFileSync(join(sqlHomeB, "dev", "handoffs", "My.App", "sql-dev.md"), "utf8");

      await runBoard(sqlHomeB, ["checkout", "done", "--seat", "sql-dev", "--project", "My.App", "--role", "dev"], { BOARD_URL: localUrl });
      await runBoard(sqlHomeB, ["checkin", "--seat", "sql-dev", "--project", "My.App", "--role", "dev"], { BOARD_URL: localUrl });
      const sqlThreadB = JSON.parse(readFileSync(join(sqlHomeB, "dev", "handoffs", "My.App", "board", "sql-dev.json"), "utf8")).thread;
      await runBoard(sqlHomeA, ["status", "blocked", "after reopen", "--seat", "sql-dev", "--project", "My.App", "--role", "dev"], { BOARD_URL: localUrl });
      const readBlocked = JSON.parse(
        await runBoard(sqlHomeB, ["read", "--channel", "my-app/status", "--label", "state=blocked", "--json"], { BOARD_URL: localUrl }),
      );
      const sqlReg1 = JSON.parse(
        await runBoard(
          sqlHomeA,
          ["register-machine", "--machine", "workstation-a", "--tier", "always-on", "--root", devRoot, "--json"],
          { ...isoEnv, BOARD_URL: localUrl },
        ),
      );
      const sqlReg2 = JSON.parse(
        await runBoard(
          sqlHomeA,
          ["register-machine", "--machine", "workstation-a", "--tier", "always-on", "--root", devRoot, "--json"],
          { ...isoEnv, BOARD_URL: localUrl },
        ),
      );
      const sqlMachines = JSON.parse(
        await runBoard(sqlHomeB, ["machines", "--repo", "rdtiv/bf", "--json"], { ...isoEnv, BOARD_URL: localUrl }),
      );
      check("real @vercel/board/backend-local SQLite server passes handoff, cross-Mac resume, reopen, machine upsert, and filtered read", () => {
        assert.ok(existsSync(join(sqlDataDir, "local.db")), "expected real SQLite local.db file on disk");
        assert.match(r1, /resumed/);
        assert.match(pushSql, /handoff posted/);
        assert.match(fetchSql, /fetched the handoff/);
        assert.equal(sqlHandoffB, "# SQLite Handoff\nreal backend-local attachment\n");
        assert.notEqual(sqlThreadA, sqlThreadB);
        assert.equal(readBlocked.threads.length, 1);
        assert.equal(readBlocked.threads[0].message.id, sqlThreadB);
        assert.equal(sqlReg1.action, "registered");
        assert.equal(sqlReg2.action, "updated");
        assert.equal(sqlReg2.id, sqlReg1.id);
        assert.equal(sqlMachines.machines.length, 1);
        assert.equal(sqlMachines.machines[0].machine, "workstation-a");
      });

      // 20. Handoff attId + sha256 tracking across clock skew, local edit safety, --stdout, --force.
      const sqlHandoffPathA = join(sqlHomeA, "dev", "handoffs", "My.App", "sql-dev.md");
      const sqlHandoffPathB = join(sqlHomeB, "dev", "handoffs", "My.App", "sql-dev.md");
      writeFileSync(sqlHandoffPathA, "# SQLite Handoff v2\n", "utf8");
      await runBoard(sqlHomeA, ["status", "handoff", "v2 handoff", "--attach", sqlHandoffPathA, "--seat", "sql-dev", "--project", "My.App", "--role", "dev"], { BOARD_URL: localUrl });
      // First fetch to B so B records meta for v2.
      await runBoard(sqlHomeB, ["fetch-handoff", "--seat", "sql-dev", "--project", "My.App"], { BOARD_URL: localUrl });
      // Now A uploads v3, while B's unmodified v2 copy has its mtime bumped 10m into the future (clock skew).
      writeFileSync(sqlHandoffPathA, "# SQLite Handoff v3\n", "utf8");
      await runBoard(sqlHomeA, ["status", "handoff", "v3 handoff", "--attach", sqlHandoffPathA, "--seat", "sql-dev", "--project", "My.App", "--role", "dev"], { BOARD_URL: localUrl });
      const future = new Date(Date.now() + 600_000);
      utimesSync(sqlHandoffPathB, future, future);
      const outSkew = await runBoard(sqlHomeB, ["fetch-handoff", "--seat", "sql-dev", "--project", "My.App"], { BOARD_URL: localUrl });
      const bAfterSkew = readFileSync(sqlHandoffPathB, "utf8");

      // Now edit B locally with a slow clock (past mtime) -> default preserves it, --stdout reads Board, --force replaces it.
      const pastSql = new Date(Date.now() - 600_000);
      writeFileSync(sqlHandoffPathB, "# Local unuploaded edit\n", "utf8");
      utimesSync(sqlHandoffPathB, pastSql, pastSql);
      const outPreserve = await runBoard(sqlHomeB, ["fetch-handoff", "--seat", "sql-dev", "--project", "My.App"], { BOARD_URL: localUrl });
      const bPreserved = readFileSync(sqlHandoffPathB, "utf8");
      const outStdout = await runBoard(sqlHomeB, ["fetch-handoff", "--stdout", "--seat", "sql-dev", "--project", "My.App"], { BOARD_URL: localUrl });
      const bStillPreserved = readFileSync(sqlHandoffPathB, "utf8");
      const outForce = await runBoard(sqlHomeB, ["fetch-handoff", "--force", "--seat", "sql-dev", "--project", "My.App"], { BOARD_URL: localUrl });
      const bAfterForce = readFileSync(sqlHandoffPathB, "utf8");
      const bPrevAfterForce = readFileSync(sqlHandoffPathB.replace(/\.md$/, ".md.prev"), "utf8");

      check("fetch-handoff tracks attId+sha256 across clock skew, protects local edits, and supports --stdout and --force", () => {
        assert.match(outSkew, /fetched the handoff/);
        assert.equal(bAfterSkew, "# SQLite Handoff v3\n");
        assert.match(outPreserve, /unuploaded edits/);
        assert.equal(bPreserved, "# Local unuploaded edit\n");
        assert.equal(outStdout, "# SQLite Handoff v3\n");
        assert.equal(bStillPreserved, "# Local unuploaded edit\n");
        assert.match(outForce, /fetched the handoff/);
        assert.equal(bAfterForce, "# SQLite Handoff v3\n");
        assert.equal(bPrevAfterForce, "# Local unuploaded edit\n");
      });

      // 21. Per-seat inbox (--unread, --mark-read, --wait live mention wake) on real SQLite server.
      await runBoard(sqlHomeA, ["checkin", "--seat", "sql-cos", "--project", "My.App", "--role", "cos"], { BOARD_URL: localUrl });
      await runBoard(sqlHomeB, ["status", "working", "ping @tester/sql-cos review PR 42", "--seat", "sql-dev", "--project", "My.App", "--role", "dev"], { BOARD_URL: localUrl });
      const inboxUnread = JSON.parse(
        await runBoard(sqlHomeA, ["inbox", "--unread", "--seat", "sql-cos", "--project", "My.App", "--json"], { BOARD_URL: localUrl }),
      );
      const mentionThread = inboxUnread.items?.[0]?.thread;
      const markOut = JSON.parse(
        await runBoard(sqlHomeA, ["inbox", "--mark-read", mentionThread, "--seat", "sql-cos", "--project", "My.App", "--json"], { BOARD_URL: localUrl }),
      );
      const inboxAfterMark = JSON.parse(
        await runBoard(sqlHomeA, ["inbox", "--unread", "--seat", "sql-cos", "--project", "My.App", "--json"], { BOARD_URL: localUrl }),
      );
      const badCombo = await runBoard(sqlHomeA, ["inbox", "--unread", "--wait", "5s", "--seat", "sql-cos", "--project", "My.App"], { BOARD_URL: localUrl });

      // Start --wait 8s anchored at current cursor, then post a mention from another seat and confirm wake.
      const waitPromise = runBoard(
        sqlHomeA,
        ["inbox", "--wait", "8s", "--after", inboxAfterMark.cursor, "--seat", "sql-cos", "--project", "My.App", "--json"],
        { BOARD_URL: localUrl },
      );
      await new Promise((r) => setTimeout(r, 250));
      await runBoard(sqlHomeB, ["status", "working", "hey @tester/sql-cos second review ready", "--seat", "sql-dev", "--project", "My.App", "--role", "dev"], { BOARD_URL: localUrl });
      const waitResult = JSON.parse(await waitPromise);

      check("per-seat inbox supports --unread, --mark-read, flag validation, and live --wait wake on real SQLite server", () => {
        assert.equal(parseDurationMs("30m"), 1_800_000);
        assert.equal(parseDurationMs("5s"), 5_000);
        assert.equal(parseDurationMs("bad"), null);
        assert.ok(mentionThread, "expected unread mention item in sql-cos inbox");
        assert.equal(markOut.marked, true);
        assert.equal(inboxAfterMark.items.length, 0);
        assert.match(badCombo, /cannot be combined/);
        assert.equal(waitResult.timeout, false);
        assert.equal(waitResult.event?.type, "inbox.item");
        assert.match(waitResult.event?.item?.last?.text || "", /second review ready/);
      });

      // 22. End-to-end sweep (preview, --apply, CoS protection, --include-cos, label-reopen protection,
      //     strict flag rejection) on real SQLite server with a deterministic frozen clock (zero wall-clock flakiness).
      const sweepChan = "sweep-app/status";
      await runBoard(sqlHomeA, ["checkin", "--seat", "sw-cos", "--channel", sweepChan, "--role", "cos"], { BOARD_URL: localUrl });
      await runBoard(sqlHomeA, ["checkin", "--seat", "sw-old", "--channel", sweepChan, "--role", "dev"], { BOARD_URL: localUrl });
      await runBoard(sqlHomeA, ["checkin", "--seat", "sw-done", "--channel", sweepChan, "--role", "dev"], { BOARD_URL: localUrl });
      await runBoard(sqlHomeA, ["status", "done", "wrapped up PR", "--seat", "sw-done", "--channel", sweepChan, "--role", "dev"], { BOARD_URL: localUrl });
      await runBoard(sqlHomeA, ["checkin", "--seat", "sw-reopen", "--channel", sweepChan, "--role", "dev"], { BOARD_URL: localUrl });

      // Ensure strict timestamp separation around cutoffMs so frozenNow = cutoffMs + 24h
      // makes pre-cutoff threads strictly > 24h old and post-cutoff threads/events strictly < 24h old.
      await new Promise((r) => setTimeout(r, 40));
      const cutoffMs = Date.now();
      await new Promise((r) => setTimeout(r, 40));

      await runBoard(sqlHomeB, ["checkin", "--seat", "sw-fresh", "--channel", sweepChan, "--role", "dev"], { BOARD_URL: localUrl });
      // Relabel sw-reopen (state-only, editedAt remains null) AFTER cutoffMs to verify label-event freshness on real SQLite.
      const reopenRead = JSON.parse(
        await runBoard(sqlHomeA, ["read", "--channel", sweepChan, "--limit", "20", "--json"], { BOARD_URL: localUrl }),
      );
      const reopenRootId = reopenRead.threads.find((t) => t.message?.labels?.seat === "sw-reopen")?.message?.id;
      assert.ok(reopenRootId, "expected sw-reopen root thread on real SQLite server");
      const reopenRes = await fetch(
        `${localUrl}/messages/${encodeURIComponent(reopenRootId)}/labels`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ set: { state: "blocked" } }),
        },
      );
      assert.ok(reopenRes.ok, `expected 200 relabeling sw-reopen, got ${reopenRes.status}`);

      const frozenNow = cutoffMs + 86_400_000;
      const frozenEnv = {
        BOARD_URL: localUrl,
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(`Date.now=()=>${frozenNow};`)}`,
      };

      // Invalid / dangerous flags fail gracefully without mutating.
      const badSweep = JSON.parse(
        await runBoard(sqlHomeA, ["sweep", "--channel", sweepChan, "--older-than", "0d", "--json"], frozenEnv),
      );
      const missingFlagVal = JSON.parse(
        await runBoard(sqlHomeA, ["sweep", "--channel", sweepChan, "--older-than", "--apply", "--json"], frozenEnv),
      );
      const swallowedDrySql = JSON.parse(
        await runBoard(sqlHomeA, ["sweep", "--channel", sweepChan, "--seat", "--dry-run", "--apply", "--json"], frozenEnv),
      );
      const typoFlagSql = JSON.parse(
        await runBoard(sqlHomeA, ["sweep", "--chanel", sweepChan, "--json"], frozenEnv),
      );
      // --dry-run overrides --apply and =value syntax parses cleanly.
      const dryOverride = JSON.parse(
        await runBoard(sqlHomeA, ["sweep", `--channel=${sweepChan}`, "--older-than=30d", "--apply", "--dry-run", "--json"], frozenEnv),
      );
      // Default preview (no --apply) lists sw-old and sw-done, protects sw-cos, keeps sw-fresh and sw-reopen.
      const previewOut = JSON.parse(
        await runBoard(sqlHomeA, ["sweep", "--channel", sweepChan, "--older-than", "24h", "--done-older-than", "24h", "--json"], frozenEnv),
      );
      // Apply closes sw-old and sw-done while protecting sw-cos and keeping sw-fresh + sw-reopen.
      const applyOut = JSON.parse(
        await runBoard(sqlHomeA, ["sweep", "--channel", sweepChan, "--older-than", "24h", "--done-older-than", "24h", "--apply", "--json"], frozenEnv),
      );
      // Verify labels & audit reply persisted on the real SQLite Board.
      const afterApplyRead = JSON.parse(
        await runBoard(sqlHomeA, ["read", "--channel", sweepChan, "--limit", "20", "--json"], { BOARD_URL: localUrl }),
      );
      // Second sweep with --include-cos --apply now closes sw-cos, leaving sw-fresh and sw-reopen open.
      const applyCosOut = JSON.parse(
        await runBoard(sqlHomeA, ["sweep", "--channel", sweepChan, "--older-than", "24h", "--done-older-than", "24h", "--include-cos", "--apply", "--json"], frozenEnv),
      );
      const afterCosRead = JSON.parse(
        await runBoard(sqlHomeA, ["read", "--channel", sweepChan, "--limit", "20", "--json"], { BOARD_URL: localUrl }),
      );

      check("sweep previews, applies state=off+closed=true with audit reply, protects CoS and label-reopened cards on real SQLite server", () => {
        assert.match(badSweep.error || "", /invalid --older-than/);
        assert.match(missingFlagVal.error || "", /--older-than requires a duration/);
        assert.match(swallowedDrySql.error || "", /--seat requires a seat name/);
        assert.match(typoFlagSql.error || "", /unknown or unsupported flag.*--chanel/);
        assert.equal(dryOverride.mode, "dry-run");
        assert.equal(dryOverride.olderThan, "30d");
        assert.equal(dryOverride.applyRequested, true);

        assert.equal(previewOut.mode, "preview");
        assert.deepEqual(previewOut.candidates.map((c) => c.seat).sort(), ["sw-done", "sw-old"]);
        assert.deepEqual(previewOut.protectedCos.map((c) => c.seat), ["sw-cos"]);
        assert.equal(previewOut.keptCount, 2, "sw-fresh and label-reopened sw-reopen must stay active");

        assert.equal(applyOut.mode, "apply");
        assert.deepEqual(applyOut.closed.map((c) => c.seat).sort(), ["sw-done", "sw-old"]);
        assert.equal(applyOut.failed.length, 0);
        assert.deepEqual(applyOut.protectedCos.map((c) => c.seat), ["sw-cos"]);

        const bySeatAfterApply = Object.fromEntries(
          afterApplyRead.threads.map((t) => [t.message.labels.seat, t]),
        );
        assert.equal(bySeatAfterApply["sw-old"].message.labels.state, "off");
        assert.equal(bySeatAfterApply["sw-old"].message.labels.closed, "true");
        assert.match(bySeatAfterApply["sw-old"].last?.text || "", /\[ops\] swept inactive seat sw-old/);
        assert.equal(bySeatAfterApply["sw-done"].message.labels.state, "off");
        assert.equal(bySeatAfterApply["sw-done"].message.labels.closed, "true");
        assert.equal(bySeatAfterApply["sw-cos"].message.labels.state, "working");
        assert.notEqual(bySeatAfterApply["sw-cos"].message.labels.closed, "true");
        assert.equal(bySeatAfterApply["sw-fresh"].message.labels.state, "working");
        assert.equal(bySeatAfterApply["sw-reopen"].message.labels.state, "blocked");
        assert.notEqual(bySeatAfterApply["sw-reopen"].message.labels.closed, "true");

        assert.deepEqual(applyCosOut.closed.map((c) => c.seat), ["sw-cos"]);
        const bySeatAfterCos = Object.fromEntries(
          afterCosRead.threads.map((t) => [t.message.labels.seat, t]),
        );
        assert.equal(bySeatAfterCos["sw-cos"].message.labels.state, "off");
        assert.equal(bySeatAfterCos["sw-cos"].message.labels.closed, "true");
        assert.equal(bySeatAfterCos["sw-fresh"].message.labels.state, "working");
        assert.equal(bySeatAfterCos["sw-reopen"].message.labels.state, "blocked");
      });

      // 23. Multi-runtime seat labels (`runtime=gemini|grok`), env-var identity, and `checkout --if-open` idempotency.
      const rtChan = "runtime-lab/status";
      await runBoard(sqlHomeA, ["checkin", "--channel", rtChan, "--project", "runtime-lab"], {
        BOARD_URL: localUrl,
        AGENT_KIT_SEAT: "rl-review2",
        AGENT_KIT_ROLE: "review",
        AGENT_KIT_RUNTIME: "agy",
      });
      await runBoard(sqlHomeA, ["status", "working", "auditing PR #9", "--project", "runtime-lab"], {
        BOARD_URL: localUrl,
        AGENT_KIT_SEAT: "rl-review2",
        AGENT_KIT_ROLE: "review",
        AGENT_KIT_RUNTIME: "gemini",
      });
      const rtRead1 = JSON.parse(
        await runBoard(sqlHomeA, ["read", "--channel", rtChan, "--limit", "10", "--json"], { BOARD_URL: localUrl }),
      );
      // Switching the same seat to claude unsets `runtime` so no stale gemini badge persists.
      await runBoard(sqlHomeA, ["checkin", "--channel", rtChan, "--seat", "rl-review2", "--role", "review", "--runtime", "claude", "--project", "runtime-lab"], {
        BOARD_URL: localUrl,
      });
      const rtRead2 = JSON.parse(
        await runBoard(sqlHomeA, ["read", "--channel", rtChan, "--limit", "10", "--json"], { BOARD_URL: localUrl }),
      );
      // First `checkout --if-open` closes the open thread; second `checkout --if-open` is a silent no-op (no ghost card).
      const co1 = await runBoard(sqlHomeA, ["checkout", "session closed", "--if-open", "--channel", rtChan, "--seat", "rl-review2", "--project", "runtime-lab"], {
        BOARD_URL: localUrl,
      });
      const co2 = await runBoard(sqlHomeA, ["checkout", "session closed", "--if-open", "--channel", rtChan, "--seat", "rl-review2", "--project", "runtime-lab"], {
        BOARD_URL: localUrl,
      });
      const rtRead3 = JSON.parse(
        await runBoard(sqlHomeA, ["read", "--channel", rtChan, "--limit", "10", "--json"], { BOARD_URL: localUrl }),
      );
      check("multi-runtime env identity sets/preserves/unsets runtime label and checkout --if-open prevents duplicate off cards", () => {
        assert.equal(normalizeRuntime("agy"), "gemini");
        assert.equal(normalizeRuntime("antigravity"), "gemini");
        assert.equal(normalizeRuntime("gemini"), "gemini");
        assert.equal(normalizeRuntime("grok"), "grok");
        assert.equal(normalizeRuntime("claude"), "claude");
        assert.equal(normalizeRuntime("claude-code"), "claude");
        assert.equal(normalizeRuntime(""), null);
        assert.equal(normalizeRuntime("not a runtime!"), null);

        assert.equal(rtRead1.threads.length, 1);
        assert.equal(rtRead1.threads[0].message.labels.seat, "rl-review2");
        assert.equal(rtRead1.threads[0].message.labels.runtime, "gemini");
        assert.equal(rtRead1.threads[0].message.labels.state, "working");

        assert.equal(rtRead2.threads.length, 1);
        assert.equal(rtRead2.threads[0].message.labels.runtime, undefined);

        assert.match(co1, /checked out/);
        assert.match(co2, /no open thread; nothing to check out/);
        assert.equal(rtRead3.threads.length, 1, "second checkout --if-open must not post a duplicate off thread");
        assert.equal(rtRead3.threads[0].message.labels.state, "off");
        assert.equal(rtRead3.threads[0].message.labels.closed, "true");
      });

      // 24. End-to-end interactive seat-launch.mjs against real SQLite Board (fake agy & fake grok):
      // pre-launch checkin -> child receives AGENT_KIT_* env -> exit runs idempotent checkout --if-open.
      const slBoardHome = join(scratch, "sl-board-home");
      const slBoardRepo = join(scratch, "sl-board-repo");
      mkdirSync(join(slBoardHome, ".claude", "scripts"), { recursive: true });
      mkdirSync(slBoardRepo, { recursive: true });
      await execFileAsync("git", ["init", "-q"], { cwd: slBoardRepo });
      writeFileSync(join(slBoardHome, ".claude", "scripts", "board.mjs"), readFileSync(BOARD_MJS, "utf8"));
      const fakeAgyEnvLog = join(scratch, "fake-agy-board.env");
      const fakeAgyBin = join(scratch, "fake-agy-board.sh");
      writeFileSync(
        fakeAgyBin,
        `#!/usr/bin/env bash
printf 'SEAT=%s\nROLE=%s\nRUNTIME=%s\nCHECKIN_AT=%s\nARG1=%s\n' "$AGENT_KIT_SEAT" "$AGENT_KIT_ROLE" "$AGENT_KIT_RUNTIME" "$AGENT_KIT_CHECKIN_AT" "$1" > "$FAKE_ENV_LOG"
`,
      );
      chmodSync(fakeAgyBin, 0o755);
      await execFileAsync(
        process.execPath,
        [join(REPO_DIR, "scripts", "seat-launch.mjs"), "review", "sl-review2", "--runtime", "agy", "--cwd", slBoardRepo],
        {
          env: {
            ...process.env,
            HOME: slBoardHome,
            BOARD_URL: localUrl,
            AGENT_KIT_BOARD_MJS: BOARD_MJS,
            AGENT_KIT_AGY_BIN: fakeAgyBin,
            FAKE_ENV_LOG: fakeAgyEnvLog,
          },
        },
      );
      const agyEnvOut = readFileSync(fakeAgyEnvLog, "utf8");
      const agyRead = JSON.parse(
        await runBoard(slBoardHome, ["read", "--channel", "sl-board-repo/status", "--limit", "10", "--json"], {
          BOARD_URL: localUrl,
        }),
      );
      // Also verify runtime-session-start.mjs dedupe + stale re-checkin + runtime-session-end.mjs on real SQLite Board.
      const grokHookHome = join(scratch, "grok-hook-home");
      mkdirSync(join(grokHookHome, ".claude", "scripts"), { recursive: true });
      const { stdout: grokStartOut } = await execFileAsync(
        process.execPath,
        [join(REPO_DIR, "hooks", "runtime-session-start.mjs")],
        {
          cwd: slBoardRepo,
          env: cleanSeatEnv({
            HOME: grokHookHome,
            BOARD_URL: localUrl,
            AGENT_KIT_BOARD_MJS: BOARD_MJS,
            AGENT_KIT_SEAT: "sl-dev2",
            AGENT_KIT_ROLE: "dev",
            AGENT_KIT_RUNTIME: "grok",
            AGENT_KIT_CHECKIN_AT: String(Date.now() - 60_000),
            GROK_HOOK_EVENT: "SessionStart",
          }),
        },
      );
      const grokOpenRead = JSON.parse(
        await runBoard(grokHookHome, ["read", "--channel", "sl-board-repo/status", "--limit", "10", "--json"], {
          BOARD_URL: localUrl,
        }),
      );
      await execFileAsync(
        process.execPath,
        [join(REPO_DIR, "hooks", "runtime-session-end.mjs")],
        {
          cwd: slBoardRepo,
          env: cleanSeatEnv({
            HOME: grokHookHome,
            BOARD_URL: localUrl,
            AGENT_KIT_BOARD_MJS: BOARD_MJS,
            AGENT_KIT_SEAT: "sl-dev2",
            AGENT_KIT_ROLE: "dev",
            AGENT_KIT_RUNTIME: "grok",
            GROK_HOOK_EVENT: "SessionEnd",
          }),
        },
      );
      const grokClosedRead = JSON.parse(
        await runBoard(grokHookHome, ["read", "--channel", "sl-board-repo/status", "--limit", "10", "--json"], {
          BOARD_URL: localUrl,
        }),
      );
      check("seat-launch --runtime agy and Grok lifecycle hooks run full checkin/checkout lifecycle on real SQLite Board", () => {
        assert.match(agyEnvOut, /SEAT=sl-review2/);
        assert.match(agyEnvOut, /ROLE=review/);
        assert.match(agyEnvOut, /RUNTIME=gemini/);
        assert.match(agyEnvOut, /CHECKIN_AT=\d+/);
        assert.match(agyEnvOut, /ARG1=-i/);
        const agyThread = agyRead.threads.find((t) => t.message.labels.seat === "sl-review2");
        assert.ok(agyThread, "expected seat-launch --runtime agy to check in sl-review2");
        assert.equal(agyThread.message.labels.runtime, "gemini");
        assert.equal(agyThread.message.labels.state, "off", "exit trap must check out sl-review2");
        assert.equal(agyThread.message.labels.closed, "true");

        assert.equal(grokStartOut.trim(), "", "Grok SessionStart hook is passive and must emit no stdout");
        const grokOpen = grokOpenRead.threads.find((t) => t.message.labels.seat === "sl-dev2");
        assert.ok(grokOpen, "stale AGENT_KIT_CHECKIN_AT must trigger SessionStart re-checkin");
        assert.equal(grokOpen.message.labels.runtime, "grok");
        assert.equal(grokOpen.message.labels.state, "working");
        const grokClosed = grokClosedRead.threads.find((t) => t.message.labels.seat === "sl-dev2");
        assert.equal(grokClosed.message.labels.state, "off");
        assert.equal(grokClosed.message.labels.closed, "true");
      });
    } finally {
      await new Promise((r) => localHttp.close(r));
      await localBackend.close();
    }
  }

  console.log(`\n${passed} passed`);
} finally {
  await new Promise((r) => mock.server.close(r));
  rmSync(scratch, { recursive: true, force: true });
}

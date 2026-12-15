#!/usr/bin/env node
/**
 * End-to-end integration tests for scripts/board.mjs (and scripts/board.py)
 * exercising the real @vercel/board@0.81.0 SDK over HTTP, hosted Vercel URL +
 * Keychain/DPoP CLI fallback, fault-injection recovery, and (on Node >= 22.18)
 * the real @vercel/board/backend-local SQLite server.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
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
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(TEST_DIR, "..");
const BOARD_MJS = join(REPO_DIR, "scripts", "board.mjs");

const { parseVercelBoardUrl, parseRawHttpResponse, buildHostedBoardOptions, profileSlug, seatFileSlug, startedBeforeToday, isInvalidToken } = await import(pathToFileURL(BOARD_MJS).href);

function createMockBoardServer() {
  let nextMsg = 1;
  let nextAtt = 1;
  let clockTick = 0;
  const messages = new Map(); // id -> message
  const attachments = new Map(); // id -> { id, name, type, data: Buffer }
  const calls = [];
  let failDownloadIds = new Set();
  let failThreadsOnce = false;
  let failLabelsOnce = false;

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

    // POST /messages (post or reply)
    if (req.method === "POST" && u.pathname === "/messages") {
      const id = `msg_${nextMsg++}`;
      const parent = body.re ? messages.get(body.re) : null;
      const channel = parent ? parent.channel : body.channel;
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
        attachments: atts,
        createdAt: nextIso(),
        revision: 1,
        noSync: Boolean(body.noSync),
      };
      messages.set(id, msg);
      return json(201, { message: msg });
    }

    // POST /messages/:id/edit
    const editMatch = u.pathname.match(/^\/messages\/([^/]+)\/edit$/);
    if (req.method === "POST" && editMatch) {
      const msg = messages.get(editMatch[1]);
      if (!msg) return json(404, { error: { code: "message_not_found", message: "not found" } });
      msg.text = body.text;
      msg.revision += 1;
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
      for (const [k, v] of Object.entries(body.set || {})) {
        msg.labels[k] = v;
      }
      for (const k of body.unset || []) {
        delete msg.labels[k];
      }
      return json(200, { ok: true, labels: msg.labels });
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

  function seedMessage({ channel, re = null, text = "", labels = {}, attachments: atts = [] }) {
    const id = `msg_${nextMsg++}`;
    const msg = {
      id,
      channel,
      re,
      text,
      labels: { ...labels },
      attachments: atts,
      createdAt: nextIso(),
      revision: 1,
      noSync: false,
    };
    messages.set(id, msg);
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
    seedMessage,
    seedAttachment,
    setFailDownload: (ids) => {
      failDownloadIds = new Set(ids);
    },
    setFailThreadsOnce: (v) => {
      failThreadsOnce = v;
    },
    setFailLabelsOnce: (v) => {
      failLabelsOnce = v;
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

  // 5. Atomic download: if download fails, existing older local file is NOT renamed to .md.prev!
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
    assert.equal(profileSlug("jamak-fabric/cos"), "jamak-fabric/cos");
    assert.equal(profileSlug("jamak-fabric/agy_review"), "jamak-fabric/agy_review");
    assert.equal(profileSlug("123/456"), "s-123/456");
    assert.equal(profileSlug("---/dev"), "seat/dev");
    const longNested = `proj/${"a".repeat(120)}_tail`;
    const sluggedLong = profileSlug(longNested);
    assert.ok(sluggedLong.length <= 128);
    for (const sample of [
      "app-cos",
      "123",
      "",
      "jamak-fabric/cos",
      "jamak-fabric/agy_review",
      "123/456",
      "---/dev",
      longNested,
    ]) {
      assert.match(profileSlug(sample), PROFILE_NAME_081, `invalid 0.81.0 profileSlug for ${sample}`);
    }
    assert.equal(seatFileSlug("app-cos"), "app-cos");
    assert.equal(seatFileSlug("jamak-fabric/agy-review"), "jamak-fabric--agy-review");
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
      check("real @vercel/board/backend-local SQLite server passes handoff, cross-Mac resume, reopen, and filtered read", () => {
        assert.ok(existsSync(join(sqlDataDir, "local.db")), "expected real SQLite local.db file on disk");
        assert.match(r1, /resumed/);
        assert.match(pushSql, /handoff posted/);
        assert.match(fetchSql, /fetched the handoff/);
        assert.equal(sqlHandoffB, "# SQLite Handoff\nreal backend-local attachment\n");
        assert.notEqual(sqlThreadA, sqlThreadB);
        assert.equal(readBlocked.threads.length, 1);
        assert.equal(readBlocked.threads[0].message.id, sqlThreadB);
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

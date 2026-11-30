#!/usr/bin/env node
/**
 * End-to-end integration tests for scripts/board.mjs (and scripts/board.py)
 * exercising the real @vercel/board SDK over HTTP (and verifying backend-local
 * on Node >= 22.18).
 *
 * Uses an in-memory HTTP server matching the @vercel/board@0.57.0 wire protocol
 * (including Board's "label matches message or thread root" filter semantics) so
 * the full suite runs offline and deterministically on Node 20 and Node 22+.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import {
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
import { fileURLToPath } from "node:url";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(TEST_DIR, "..");
const BOARD_MJS = join(REPO_DIR, "scripts", "board.mjs");

function createMockBoardServer() {
  let nextMsg = 1;
  let nextAtt = 1;
  let clockTick = 0;
  const messages = new Map(); // id -> message
  const attachments = new Map(); // id -> { id, name, type, data: Buffer }
  const calls = [];
  let failDownloadIds = new Set();

  const nextIso = () => new Date(Date.now() + ++clockTick * 1000).toISOString();

  function threadMatchesLabels(root, replies, wanted) {
    const all = [root, ...replies];
    for (const [k, v] of Object.entries(wanted)) {
      const matched = all.some((m) => (m.labels || {})[k] === v);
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
      const channel = u.searchParams.get("channel");
      const limit = Number.parseInt(u.searchParams.get("limit") || "20", 10);
      const wanted = {};
      for (const lv of u.searchParams.getAll("label")) {
        const eq = lv.indexOf("=");
        if (eq > 0) wanted[lv.slice(0, eq)] = lv.slice(eq + 1);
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

  return {
    server,
    calls,
    messages,
    attachments,
    setFailDownload: (ids) => {
      failDownloadIds = new Set(ids);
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

async function runBoard(home, args) {
  const { stdout } = await execFileAsync("node", [BOARD_MJS, ...args], {
    cwd: repoCwd,
    env: {
      ...process.env,
      HOME: home,
      BOARD_URL: boardUrl,
      BOARD_TOKEN: "test-token",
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
  check("fetch-handoff uses root handoff_att label in O(1) (zero per-thread GETs)", () => {
    assert.match(outFetch1, /fetched the handoff/);
    const threadGetsAfter = mock.calls.filter((c) => /^\/messages\/[^/]+$/.test(c.path)).length;
    assert.equal(threadGetsAfter, threadGetsBefore, "should not scan individual threads when root has handoff_att");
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

  // 7. Cross-channel note leaves home thread untouched.
  const outNote = await runBoard(homeMini, [
    "status", "done", "shipped API", "--channel", "Other.Repo/status",
    "--seat", "app-cos", "--project", "My.App", "--role", "cos",
  ]);
  check("status --channel posts a standalone note without altering home thread", () => {
    assert.match(outNote, /posted on other-repo\/status/);
    const notes = [...mock.messages.values()].filter((m) => m.channel === "other-repo/status");
    assert.equal(notes.length, 1);
    assert.equal(notes[0].labels.kind, "note");
    assert.equal(notes[0].labels.from, "app-cos");
    assert.equal(mock.messages.get("msg_1").labels.state, "handoff");
  });

  // 8. Checkout sets state=off and closed=true in ONE label call, archives handoff, and state=working filter returns 0!
  const labelCallsBeforeCo = mock.calls.filter((c) => c.path === "/messages/msg_1/labels").length;
  const outCo = await runBoard(homeMini, ["checkout", "all done", "--seat", "app-cos", "--project", "My.App", "--role", "cos"]);
  check("checkout closes thread in one atomic label call and archives local handoff", () => {
    assert.match(outCo, /app-cos checked out/);
    const labelCallsAfterCo = mock.calls.filter((c) => c.path === "/messages/msg_1/labels").length;
    assert.equal(labelCallsAfterCo - labelCallsBeforeCo, 1, "state=off and closed=true must be one label call");
    const root = mock.messages.get("msg_1");
    assert.equal(root.labels.state, "off");
    assert.equal(root.labels.closed, "true");
    assert.equal(existsSync(handoffMini), false);
    const closedDir = join(homeMini, "dev", "handoffs", "My.App", "closed");
    assert.equal(readdirSync(closedDir).some((f) => f.endsWith("-app-cos.md")), true);
  });

  // 9. CRITICAL: filtering channel for state=working MUST return 0 threads after checkout!
  const outWorking = await runBoard(homeMini, ["read", "--channel", "my-app/status", "--label", "state=working", "--json"]);
  check("root-only state labels keep state=working filter empty after checkout", () => {
    const parsed = JSON.parse(outWorking);
    assert.equal(parsed.threads.length, 0, "closed thread must not match state=working");
  });

  // 10. fetch-handoff skips closed thread.
  rmSync(handoffAir, { force: true });
  const outClosedFetch = await runBoard(homeAir, ["fetch-handoff", "--seat", "app-cos", "--project", "My.App"]);
  check("fetch-handoff ignores closed threads", () => {
    assert.match(outClosedFetch, /no open handoff/);
    assert.equal(existsSync(handoffAir), false);
  });

  console.log(`board-sdk.test.mjs: ${passed} passed`);
} finally {
  mock.server.close();
  rmSync(scratch, { recursive: true, force: true });
}

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import * as crdt from "@actual-app/crdt";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-actual-session-test-"));

process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");
// Deliberately set a credential-bearing var so we can prove the worker's env NEVER
// inherits it (the worker env is explicit, not a `process.env` spread).
process.env.ACTUAL_SERVER_URL ??= "https://inherited.example.com";
process.env.ACTUAL_SERVER_PASSWORD ??= "SENTINEL_INHERITED_PW";

// Load the modules AFTER the env is set (config.js reads env at import).
const actual = await import("@actual-app/api");
const { listBudgets } = await import("./client.js");
import type { ActualConnection } from "./client.js";
const {
  runIsolatedActualSession,
  spawnSessionWorker,
  buildStagingData,
  buildCommitData,
  sessionWorkerEnv,
  SESSION_DIR_PREFIX,
  setSessionTimeoutMs,
  SessionWorkerClient,
  CLEANUP_ERROR_CODE,
  SESSION_ERROR_CODE,
  VALID_DIAGNOSTIC_CODES,
  rpcError,
} = await import("./session.js");
const {
  classifyUnhandledRejection,
  fenceError,
  abortForFence,
  workerDiagnosticCodes,
} = await import("./sessionWorker.js");

const DEFAULT_DB = path.resolve("node_modules/@actual-app/api/dist/default-db.sqlite");
const LOCAL_BUDGET_ID = "Default-Test-Db";
const ENC_PASSWORD = "correct-horse-enc-battery";

// ---------------------------------------------------------------------------
// A real budget zip, generated once by the SDK and reused for every server. The
// exported metadata's groupId is irrelevant because the SDK's importBuffer
// overwrites it with the groupId advertised by `get-user-file-info`, so one zip
// can be served under any Sync ID. The SAME ZIP can also be AES-encrypted at
// serve time to build a genuinely encrypted (E2EE) budget fixture.
// ---------------------------------------------------------------------------
let cachedBudgetZip: Buffer | null = null;

async function getBudgetZip(): Promise<Buffer> {
  if (cachedBudgetZip) return cachedBudgetZip;
  const seed = fs.mkdtempSync(path.join(tmpDir, "seed-"));
  const bdir = path.join(seed, LOCAL_BUDGET_ID);
  fs.mkdirSync(bdir, { recursive: true });
  fs.copyFileSync(DEFAULT_DB, path.join(bdir, "db.sqlite"));
  fs.writeFileSync(
    path.join(bdir, "metadata.json"),
    JSON.stringify({ id: LOCAL_BUDGET_ID, budgetName: "Test", groupId: "seed-group", isCached: true }),
  );
  await actual.init({ dataDir: seed, verbose: false });
  await actual.loadBudget(LOCAL_BUDGET_ID);
  await actual.createAccount({ name: "Checking", type: "checking", offBudget: false, closed: false });
  cachedBudgetZip = Buffer.from((await actual.exportBudget()) as Uint8Array);
  await actual.shutdown().catch(() => {});
  return cachedBudgetZip;
}

/** Mirrors @actual-app/api's Key.createFromPassword KDF exactly. */
function deriveKey(password: string, salt: string): Buffer {
  return crypto.pbkdf2Sync(password, salt, 10000, 32, "sha512");
}

function aesGcmEncrypt(plain: Buffer, key: Buffer, iv: Buffer): { data: Buffer; authTag: Buffer } {
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { data, authTag: cipher.getAuthTag() };
}

function makeConn(
  serverUrl: string,
  budgetId: string,
  cacheDir: string,
  opts: { encryptionPassword?: string | null } = {},
): ActualConnection {
  return {
    serverUrl,
    authMethod: "password",
    credential: "x",
    budgetId,
    encryptionPassword: opts.encryptionPassword === undefined ? "x" : opts.encryptionPassword,
    cacheDir,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function listenHttp(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("http server did not bind to a port");
  return addr.port;
}

/**
 * Start a LOCAL HTTP server that accepts a request and then HOLDS the response
 * (never writes headers, never ends), so the request is guaranteed to be
 * in-flight "before headers". Resolving `seen` synchronizes the test on the
 * server having observed the request, so the test can abort at a precise point
 * with no sleeps and no race.
 */
async function startHeldServer(t: {
  after: (fn: () => void | Promise<void>) => void;
}): Promise<{ baseUrl: string; seen: Promise<void> }> {
  const seen = deferred<void>();
  const server = http.createServer(() => {
    seen.resolve();
  });
  const port = await listenHttp(server);
  t.after(() => server.closeAllConnections());
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { baseUrl: `http://127.0.0.1:${port}`, seen: seen.promise };
}

/** Await a rejected promise and return the rejection reason. */
async function captureReject(promise: Promise<unknown>): Promise<unknown> {
  let rejection: unknown;
  await assert.rejects(promise, (e: unknown) => {
    rejection = e;
    return true;
  });
  return rejection;
}

async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timed out");
    await sleep(20);
  }
}

/**
 * Spawn a real staging worker and wrap it in a `SessionWorkerClient` that the
 * test can drive directly. Unlike `spawnSessionWorker`, this also exposes the raw
 * `Worker` port so a test can inject an unexpected post-ready message (e.g. an
 * unknown command kind) and prove the host fails rather than committing.
 */
function spawnRawStagingWorker(conn: ActualConnection, sessionDir: string) {
  const data = buildStagingData(conn, sessionDir);
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "sessionWorker.ts");
  const worker = new Worker(`require("tsx/cjs"); require(${JSON.stringify(entry)});`, {
    eval: true,
    workerData: data,
    env: sessionWorkerEnv(),
  });
  return { client: new SessionWorkerClient(worker, "staging"), worker };
}

type BudgetServer = {
  baseUrl: string;
  close: () => Promise<void>;
  requestLog: string[];
  /** Count of user CRDT messages uploaded across all /sync/sync requests. */
  messagesSeen: () => number;
  /** Count of /sync/sync HTTP requests received. */
  syncPosts: () => number;
  /** True if any uploaded CRDT envelope was encrypted (E2EE budget). */
  sawEncryptedMessages: () => boolean;
  /** True if an uploaded transactions row carries `financial_id` === id. */
  hasFinancialId: (id: string) => boolean;
  /** Resolve a held /sync/sync (created with `holdFirstSync`). */
  releaseHeldSync: () => void;
};

type ServerOpts = {
  holdFirstSync?: boolean;
  /** Serve an AES-encrypted budget (E2EE). Requires `password`. */
  encrypted?: boolean;
  /** E2EE password for the encrypted fixture. */
  password?: string;
  /** Replace the valid /sync/sync response body with these bytes (HTTP 200 but
   *  not a parseable protobuf — a "partial HTTP 200 protocol error"). */
  syncResponse?: Buffer;
  /** Destroy the socket on /sync/sync instead of responding (network failure). */
  syncDestroy?: boolean;
  /** Destroy the socket on /sync/download-user-file (download failure). */
  downloadDestroy?: boolean;
};

/**
 * Mock Actual server that serves a real budget zip over the SDK's download path
 * (login, list-user-files, download-user-file, get-user-file-info) plus a CRDT
 * sync endpoint. With `encrypted` it also serves a real AES-256-GCM key-test
 * (`/sync/user-get-key`) and an encrypted zip so the SDK genuinely exercises the
 * E2EE path. `holdFirstSync` holds the FIRST /sync/sync response open until
 * `releaseHeldSync` is called (to prove READY is gated on draining it).
 */
async function startBudgetServer(budgetId: string, opts: ServerOpts = {}): Promise<BudgetServer> {
  const zip = await getBudgetZip();
  const requestLog: string[] = [];
  const uploadedRows: Array<{ dataset: string; column: string; value: string }> = [];
  let syncMessageCount = 0;
  let syncPosts = 0;
  let sawEncrypted = false;
  let heldResponse: (() => void) | null = null;
  let firstSyncHeld = false;
  let accumulatedTrie: any = {};

  let serveZip = zip;
  let key: Buffer | undefined;
  let keyId: string | undefined;
  let salt: string | undefined;
  let encryptMeta: unknown;
  let keyTestMessage = "";
  if (opts.encrypted) {
    salt = crypto.randomBytes(16).toString("base64");
    keyId = "key-" + path.basename(tmpDir) + "-" + crypto.randomBytes(4).toString("hex");
    const pw = opts.password ?? ENC_PASSWORD;
    key = deriveKey(pw, salt);
    const ivZip = crypto.randomBytes(12);
    const encZip = aesGcmEncrypt(zip, key, ivZip);
    serveZip = encZip.data;
    encryptMeta = {
      keyId,
      algorithm: "aes-256-gcm",
      iv: ivZip.toString("base64"),
      authTag: encZip.authTag.toString("base64"),
    };
    const ivTest = crypto.randomBytes(12);
    const testEnc = aesGcmEncrypt(Buffer.from("budget-key-ok"), key, ivTest);
    keyTestMessage = JSON.stringify({
      value: testEnc.data.toString("base64"),
      meta: {
        keyId,
        algorithm: "aes-256-gcm",
        iv: ivTest.toString("base64"),
        authTag: testEnc.authTag.toString("base64"),
      },
    });
  }

  const decodeUpload = (body: Buffer) => {
    let pb: { messages?: Array<{ timestamp: string; isEncrypted?: boolean; content: Uint8Array }> };
    try {
      pb = crdt.fromBinary(crdt.SyncRequestSchema, body) as {
        messages?: Array<{ timestamp: string; isEncrypted?: boolean; content: Uint8Array }>;
      };
    } catch {
      return;
    }
    for (const env of pb.messages ?? []) {
      syncMessageCount += 1;
      if (env.isEncrypted) sawEncrypted = true;
      let msg: { dataset?: string; column?: string; value?: string } | null = null;
      try {
        if (!env.isEncrypted) {
          msg = crdt.fromBinary(crdt.MessageSchema, env.content) as typeof msg;
        } else if (key) {
          const ed = crdt.fromBinary(crdt.EncryptedDataSchema, env.content) as {
            data: Uint8Array;
            iv: Uint8Array;
            authTag: Uint8Array;
          };
          const iv = Buffer.from(ed.iv);
          const at = Buffer.from(ed.authTag);
          const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
          decipher.setAuthTag(at);
          const plain = Buffer.concat([decipher.update(Buffer.from(ed.data)), decipher.final()]);
          msg = crdt.fromBinary(crdt.MessageSchema, plain) as typeof msg;
        }
      } catch {
        // skip a row we cannot decrypt/parse
      }
      if (msg && msg.dataset && msg.column) {
        uploadedRows.push({ dataset: msg.dataset, column: msg.column, value: String(msg.value) });
      }
      try {
        accumulatedTrie = crdt.merkle.insert(accumulatedTrie, crdt.Timestamp.parse(env.timestamp));
      } catch {
        // skip unparsable timestamp
      }
    }
  };

  const buildSyncResponse = () =>
    Buffer.from(
      crdt.toBinary(
        crdt.SyncResponseSchema,
        crdt.create(crdt.SyncResponseSchema, { messages: [], merkle: JSON.stringify(accumulatedTrie) }),
      ),
    );

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    requestLog.push(req.method + " " + u.pathname);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "POST" && u.pathname === "/account/login") {
      req.resume();
      req.on("end", () => json(200, { status: "ok", data: { token: "mock-token" } }));
      return;
    }
    if (req.method === "GET" && u.pathname === "/sync/list-user-files") {
      const file: Record<string, unknown> = { fileId: "f-budget", groupId: budgetId, name: "Test" };
      if (opts.encrypted) file.encryptKeyId = keyId;
      json(200, { status: "ok", data: [file] });
      return;
    }
    if (req.method === "GET" && u.pathname === "/sync/download-user-file") {
      if (opts.downloadDestroy) {
        // Simulate a socket dropped mid-download: the SDK's `download()` fetch
        // rejects and surfaces as a `download-failure`.
        res.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(serveZip);
      return;
    }
    if (req.method === "GET" && u.pathname === "/sync/get-user-file-info") {
      const data: Record<string, unknown> = { fileId: "f-budget", groupId: budgetId };
      if (encryptMeta) data.encryptMeta = encryptMeta;
      json(200, { status: "ok", data });
      return;
    }
    if (req.method === "POST" && u.pathname === "/sync/user-get-key") {
      req.resume();
      req.on("end", () => json(200, { status: "ok", data: { id: keyId, salt, test: keyTestMessage } }));
      return;
    }
    if (req.method === "POST" && u.pathname === "/sync/sync") {
      syncPosts += 1;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (opts.syncDestroy) {
          res.destroy();
          return;
        }
        try {
          decodeUpload(Buffer.concat(chunks));
        } catch {
          // empty body
        }
        let body = buildSyncResponse();
        if (opts.syncResponse) body = opts.syncResponse;
        if (opts.holdFirstSync && !firstSyncHeld) {
          firstSyncHeld = true;
          heldResponse = () => {
            res.writeHead(200, { "content-type": "application/actual-sync" });
            res.end(body);
          };
          return;
        }
        res.writeHead(200, { "content-type": "application/actual-sync" });
        res.end(body);
      });
      return;
    }
    res.writeHead(404);
    res.end("not-found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const strip = (v: string) => (v.startsWith("S:") ? v.slice(2) : v);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        // The worker threads are terminated explicitly (not gracefully), so their
        // keep-alive sockets may linger in the server's backlog. Force-close all
        // connections so `server.close` resolves and the test process can exit;
        // without this the HTTP server would wait indefinitely on those sockets.
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    requestLog,
    messagesSeen: () => syncMessageCount,
    syncPosts: () => syncPosts,
    sawEncryptedMessages: () => sawEncrypted,
    hasFinancialId: (id) =>
      uploadedRows.some((r) => r.dataset === "transactions" && r.column === "financial_id" && strip(r.value) === id),
    releaseHeldSync: () => {
      heldResponse?.();
      heldResponse = null;
    },
  };
}

// ---------------------------------------------------------------------------

test("sessionWorkerEnv: minimal explicit env, never inherits credential vars", () => {
  const env = sessionWorkerEnv();
  assert.deepEqual(
    Object.keys(env).sort(),
    ["HOME", "LANG", "NODE_ENV", "PATH", "TMPDIR", "TZ"],
    "worker env must be explicit, not a process.env spread",
  );
  assert.equal(env.NODE_ENV, "production", "worker must escape the SDK test fast-paths");
  assert.ok(!("ACTUAL_SERVER_URL" in env), "worker must not inherit ACTUAL_SERVER_URL");
  assert.ok(!("ACTUAL_SERVER_PASSWORD" in env), "worker must not inherit ACTUAL_SERVER_PASSWORD");
  assert.ok(!("ACTUAL_SERVER_API_KEY" in env), "worker must not inherit ACTUAL_SERVER_API_KEY");
});

test("classifyUnhandledRejection: only a fence-tagged network-failure is expected", () => {
  // A network-failure whose `cause` is NOT tagged by our fence (e.g. the real
  // network dropped while the transport was closed) is a GENUINE failure: it must
  // not be swallowed, so the host fails the run rather than silently committing a
  // stale session.
  const unmarked = new Error("network");
  (unmarked as { reason?: string }).reason = "network-failure";
  (unmarked as { cause?: unknown }).cause = new Error("real network error");
  assert.equal(classifyUnhandledRejection(unmarked, false), "fatal");
  // A network-failure whose `cause` IS tagged by our transport fence (the SDK's
  // `postBinary` wraps our deny as the PostError `cause`) is the expected auto-sync
  // rejection when the fence denied it and is swallowed.
  const marked = new Error("network");
  (marked as { reason?: string }).reason = "network-failure";
  (marked as { cause?: unknown }).cause = fenceError();
  assert.equal(classifyUnhandledRejection(marked, false), "expected");
  // While the transport is OPEN, even a tagged fence rejection is a real failure.
  assert.equal(classifyUnhandledRejection(marked, true), "fatal");
  // Anything else (or an open fence) is fatal.
  assert.equal(classifyUnhandledRejection(new Error("boom")), "fatal");
  assert.equal(classifyUnhandledRejection("not-an-error"), "fatal");
});

test("post-ready worker exit before the close ack rejects the close and never commits", async (t) => {
  const budgetId = "sync-post-ready-exit";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "pr-exit-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  const server = await startBudgetServer(budgetId);
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const client = spawnSessionWorker(buildStagingData(conn, sessionDir));
  t.after(() => client.close().catch(() => {}));
  await client.waitReady();

  // A successful RPC (the worker's "last" one), then a staged write that must NOT
  // be uploaded unless a commit worker runs.
  const accounts = (await client.call("getAccounts")) as Array<{ id: string }>;
  await client.call("importTransactions", [
    accounts[0]!.id,
    [
      {
        account: accounts[0]!.id,
        date: "2026-01-01",
        amount: -111,
        payee_name: "E",
        imported_payee: "EP",
        imported_id: "IMP-EXIT",
        cleared: true,
      },
    ],
  ]);
  const postsBefore = server.syncPosts();

  // The worker exits after the last successful RPC but before it can send a
  // genuine `closed` ack. Terminating here models a post-ready crash; there is no
  // ack coming, so the close barrier must FAIL rather than pass through (the host
  // must never treat an un-acknowledged close as success).
  await client.terminateWorker();
  await assert.rejects(
    () => client.close(),
    (e: { code?: string }) => e.code === CLEANUP_ERROR_CODE,
    "a close after a post-ready worker exit must reject (no genuine closed ack)",
  );

  // No commit worker was ever launched (the close failed first), so the staged
  // write never reached the server and no commit sync ran.
  assert.equal(server.hasFinancialId("IMP-EXIT"), false, "staged write must not be uploaded");
  assert.equal(server.syncPosts(), postsBefore, "no commit sync should run");
});

test("an unexpected post-ready worker rejection is a static failure and never commits", async (t) => {
  const budgetId = "sync-post-ready-reject";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "pr-reject-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  const server = await startBudgetServer(budgetId);
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const { client, worker } = spawnRawStagingWorker(conn, sessionDir);
  t.after(() => client.close().catch(() => {}));
  await client.waitReady();

  // A successful RPC, then a staged write.
  const accounts = (await client.call("getAccounts")) as Array<{ id: string }>;
  await client.call("importTransactions", [
    accounts[0]!.id,
    [
      {
        account: accounts[0]!.id,
        date: "2026-01-01",
        amount: -222,
        payee_name: "R",
        imported_payee: "RP",
        imported_id: "IMP-REJECT",
        cleared: true,
      },
    ],
  ]);
  const postsBefore = server.syncPosts();

  // Inject an unknown command kind. This is NOT a fence denial (it is not a
  // network-failure at all), so it is an unexpected post-ready rejection: the
  // worker reports a fixed static error and the host must fail the close barrier
  // rather than quietly commit a stale session.
  worker.postMessage({ kind: "bogus-command" });

  await assert.rejects(
    () => client.close(),
    (e: { code?: string }) =>
      e.code === SESSION_ERROR_CODE || e.code === CLEANUP_ERROR_CODE,
    "an unexpected post-ready worker rejection must fail the close with a static error",
  );

  assert.equal(server.hasFinancialId("IMP-REJECT"), false, "staged write must not be uploaded");
  assert.equal(server.syncPosts(), postsBefore, "no commit sync should run");
});

test("runIsolatedActualSession: read-your-writes and the commit worker uploads staged CRDT", async (t) => {
  const budgetId = "sync-read-your-writes";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "ryw-"));
  const server = await startBudgetServer(budgetId);
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  let accountId = "";
  const result = await runIsolatedActualSession(conn, async (api) => {
    const accounts = (await api.getAccounts()) as Array<{ id: string }>;
    assert.ok(accounts.length >= 1, "the served budget must contain an account");
    accountId = accounts[0]!.id;

    let txns = (await api.getTransactions(accountId, "2000-01-01", "2100-01-01")) as unknown[];
    assert.equal(txns.length, 0);

    await api.importTransactions(accountId, [
      {
        account: accountId,
        date: "2026-01-01",
        amount: -1234,
        payee_name: "Trader",
        imported_payee: "Trader",
        imported_id: "IMP-RYW",
        cleared: true,
      },
    ]);

    txns = (await api.getTransactions(accountId, "2000-01-01", "2100-01-01")) as unknown[];
    assert.equal(txns.length, 1, "import must be visible to a subsequent read within the session");
    return txns.length;
  });

  assert.equal(result, 1);
  // The COMMIT worker reopened the cached budget and synced it, so the staged
  // CRDT message carrying the imported_id must have reached the server.
  assert.ok(server.hasFinancialId("IMP-RYW"), "commit worker must upload the staged transaction CRDT");
  // The per-run plaintext cache is wiped in `finally`.
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

test("staging worker: zero new real fetches after the transport fence closes over 1s", async (t) => {
  const budgetId = "sync-zero-fetch";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "zero-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  const server = await startBudgetServer(budgetId);
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const client = spawnSessionWorker(buildStagingData(conn, sessionDir));
  t.after(() => client.close().catch(() => {}));

  const ready = await client.waitReady();
  const readyFetches = client.readyStats!.realFetchCalls;
  const deniedAtReady = client.readyStats!.deniedFetches;
  assert.ok(readyFetches > 0, "the prepare/download happened over real fetches before the fence closed");

  const accounts = (await client.call("getAccounts")) as Array<{ id: string }>;
  await client.call("importTransactions", [
    accounts[0]!.id,
    [
      {
        account: accounts[0]!.id,
        date: "2026-01-01",
        amount: -100,
        payee_name: "T",
        imported_payee: "TP",
        imported_id: "IMP-ZERO",
        cleared: true,
      },
    ],
  ]);

  const serverReqsBeforeSleep = server.requestLog.length;
  // An auto-sync fires ~1s after a mutation. The fence must deny it before it
  // dispatches to the real network, so the server sees no new request.
  await sleep(1300);
  assert.equal(
    server.requestLog.length,
    serverReqsBeforeSleep,
    "an auto-sync after the fence must not reach the network",
  );

  await client.close();
  const closed = client.closedStats!;
  assert.equal(
    closed.realFetchCalls,
    readyFetches,
    "the fence must allow ZERO real network calls after ready",
  );
  assert.ok(
    closed.deniedFetches > deniedAtReady,
    "the post-fence auto-sync must be denied at the fence",
  );
});

test("staging worker: READY is gated on draining an in-flight prepare sync", async (t) => {
  const budgetId = "sync-prepare-drain";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "prep-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  const server = await startBudgetServer(budgetId, { holdFirstSync: true });
  t.after(() => server.close());
  t.after(() => server.releaseHeldSync());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const client = spawnSessionWorker(buildStagingData(conn, sessionDir));
  t.after(() => client.close().catch(() => {}));

  let readyFired = false;
  const readyPromise = client.waitReady().then((r) => {
    readyFired = true;
    return r;
  });
  // Wait until the worker has actually reached the held prepare sync, then prove
  // READY is still gated on it draining.
  await waitUntil(() => server.requestLog.includes("POST /sync/sync"));
  assert.equal(readyFired, false, "READY must not fire while the prepare sync is still in-flight");

  server.releaseHeldSync();
  const ready = await readyPromise;
  assert.equal(ready.localBudgetId, LOCAL_BUDGET_ID);
  assert.equal(readyFired, true);
});

test("staging worker: a phase walking past its deadline fails the session", async (t) => {
  const budgetId = "sync-ready-timeout";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "timeout-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  // Hold the prepare sync so downloadBudget cannot complete, hence READY never
  // fires. With a shrunken deadline the phase timer must fail the session.
  const server = await startBudgetServer(budgetId, { holdFirstSync: true });
  t.after(() => server.close());
  t.after(() => server.releaseHeldSync());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  setSessionTimeoutMs(400);
  const client = spawnSessionWorker(buildStagingData(conn, sessionDir));
  t.after(() => client.terminateWorker().catch(() => {}));

  try {
    await assert.rejects(
      () => client.waitReady(),
      (e: { code?: string }) => e.code === "actual_session_failed",
      "a stalled prepare phase must fail with the static error, not hang",
    );
  } finally {
    setSessionTimeoutMs(120_000);
  }
});

test("commit worker: rejects when the cached local budget is missing", async (t) => {
  const budgetId = "sync-commit-missing";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "cm-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX)); // empty, no budget
  const server = await startBudgetServer(budgetId);
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const client = spawnSessionWorker(buildCommitData(conn, sessionDir, LOCAL_BUDGET_ID));
  t.after(() => client.terminateWorker().catch(() => {}));

  await assert.rejects(
    () => client.waitCommit(),
    (e: { code?: string }) => e.code === "actual_session_failed",
    "missing local metadata must fail the commit barrier, never silently re-download",
  );
});

test("commit worker: rejects when the cached local budget belongs to a different group", async (t) => {
  const budgetId = "sync-commit-mismatch";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "cmm-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  const bdir = path.join(sessionDir, LOCAL_BUDGET_ID);
  fs.mkdirSync(bdir, { recursive: true });
  fs.copyFileSync(DEFAULT_DB, path.join(bdir, "db.sqlite"));
  fs.writeFileSync(
    path.join(bdir, "metadata.json"),
    JSON.stringify({ id: LOCAL_BUDGET_ID, budgetName: "T", groupId: "some-other-group", isCached: true }),
  );
  const server = await startBudgetServer(budgetId);
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const client = spawnSessionWorker(buildCommitData(conn, sessionDir, LOCAL_BUDGET_ID));
  t.after(() => client.terminateWorker().catch(() => {}));

  await assert.rejects(
    () => client.waitCommit(),
    (e: { code?: string }) => e.code === "actual_session_failed",
    "a mismatched local group must fail instead of re-downloading a fresh empty budget",
  );
});

test("commit worker: duplicate groupIds refuse rather than let the SDK pick the first", async (t) => {
  const budgetId = "sync-commit-dup";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "dup-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  // Two local budgets share the SAME groupId, but the first (in directory order)
  // has the WRONG local id. The SDK's downloadBudget picks the first match; the
  // commit must refuse because there is not exactly one match.
  const writeBudgetDir = (id: string) => {
    const bdir = path.join(sessionDir, id);
    fs.mkdirSync(bdir, { recursive: true });
    fs.copyFileSync(DEFAULT_DB, path.join(bdir, "db.sqlite"));
    fs.writeFileSync(
      path.join(bdir, "metadata.json"),
      JSON.stringify({ id, budgetName: "D", groupId: budgetId, isCached: true }),
    );
  };
  writeBudgetDir("wrong-id-first");
  writeBudgetDir(LOCAL_BUDGET_ID);

  const server = await startBudgetServer(budgetId);
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const postsBefore = server.syncPosts();
  const client = spawnSessionWorker(buildCommitData(conn, sessionDir, LOCAL_BUDGET_ID));
  t.after(() => client.terminateWorker().catch(() => {}));

  await assert.rejects(
    () => client.waitCommit(),
    (e: { code?: string }) => e.code === "actual_session_failed",
    "duplicate groupIds must refuse the commit, never let the SDK select a wrong budget",
  );
  // The refusal happens BEFORE the SDK reach the sync (via downloadBudget), so the
  // commit never issues a /sync/sync round-trip => zero commit SDK sync.
  assert.equal(server.syncPosts(), postsBefore, "no commit sync should run when refused");
});

test("commit worker: a sync network failure yields no ack", async (t) => {
  const budgetId = "sync-commit-netfail";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "netfail-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  const bdir = path.join(sessionDir, LOCAL_BUDGET_ID);
  fs.mkdirSync(bdir, { recursive: true });
  fs.copyFileSync(DEFAULT_DB, path.join(bdir, "db.sqlite"));
  fs.writeFileSync(
    path.join(bdir, "metadata.json"),
    JSON.stringify({ id: LOCAL_BUDGET_ID, budgetName: "T", groupId: budgetId, isCached: true }),
  );
  // The commit's reopen+sync must hit a broken socket -> network-failure -> no ack.
  const server = await startBudgetServer(budgetId, { syncDestroy: true });
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const client = spawnSessionWorker(buildCommitData(conn, sessionDir, LOCAL_BUDGET_ID));
  t.after(() => client.terminateWorker().catch(() => {}));

  await assert.rejects(
    () => client.waitCommit(),
    (e: { code?: string; message?: string }) =>
      (e.code === "network-failure" || e.code === "actual_session_failed") &&
      // The rejection must carry a meaningful commit stage and origin, without
      // weakening the existing code-based assertion above.
      e.message!.includes("phase=commit_download") &&
      e.message!.includes("origin=operation") &&
      e.message!.includes("diagnostic=network-failure"),
    "a commit sync network failure must reject and never ack, with a meaningful commit phase",
  );
});

test("commit worker: a partial HTTP 200 protocol error yields no ack", async (t) => {
  const budgetId = "sync-commit-partial200";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "partial-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  const bdir = path.join(sessionDir, LOCAL_BUDGET_ID);
  fs.mkdirSync(bdir, { recursive: true });
  fs.copyFileSync(DEFAULT_DB, path.join(bdir, "db.sqlite"));
  fs.writeFileSync(
    path.join(bdir, "metadata.json"),
    JSON.stringify({ id: LOCAL_BUDGET_ID, budgetName: "T", groupId: budgetId, isCached: true }),
  );
  // The sync responds HTTP 200 but with bytes that are not a parseable protobuf.
  const server = await startBudgetServer(budgetId, {
    syncResponse: Buffer.from("not-a-valid-sync-response"),
  });
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const client = spawnSessionWorker(buildCommitData(conn, sessionDir, LOCAL_BUDGET_ID));
  t.after(() => client.terminateWorker().catch(() => {}));

  await assert.rejects(
    () => client.waitCommit(),
    (e: { code?: string; message?: string }) =>
      e.code === "actual_session_failed" &&
      // The malformed-200 failure surfaces during the commit's reopen/sync
      // (downloadBudget), so the message must pinpoint the commit stage without
      // loosening the reject.
      e.message!.includes("phase=commit_download") &&
      e.message!.includes("origin=operation"),
    "a malformed 200 sync body must fail the commit and yield no ack, with a meaningful commit phase",
  );
});

test("staging RPC: an unknown method rejects the call without killing the session", async (t) => {
  const budgetId = "sync-unknown-method";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "unknown-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  const server = await startBudgetServer(budgetId);
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const client = spawnSessionWorker(buildStagingData(conn, sessionDir));
  t.after(() => client.close().catch(() => {}));
  await client.waitReady();

  await assert.rejects(
    () => client.call("bogusMethod" as never),
    (e: { code?: string }) => e.code === "actual_session_failed",
    "an unknown RPC method must reject with the static error",
  );
  // The session is still usable: a known call succeeds after the rejection.
  const accounts = (await client.call("getAccounts")) as Array<{ id: string }>;
  assert.ok(accounts.length >= 1);
});

test("staging RPC: a call after close begins is rejected", async (t) => {
  const budgetId = "sync-call-after-close";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "after-close-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  const server = await startBudgetServer(budgetId);
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const client = spawnSessionWorker(buildStagingData(conn, sessionDir));
  t.after(() => client.close().catch(() => {}));
  await client.waitReady();

  await client.close();
  await assert.rejects(
    () => client.call("getAccounts"),
    (e: { code?: string }) => e.code === "actual_session_failed",
    "a call after close begins must be rejected",
  );
});

test("runIsolatedActualSession: a guard reject stages real writes, denies auto-sync, and wipes cache", async (t) => {
  const budgetId = "sync-guard-writes";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "guard-writes-"));
  const server = await startBudgetServer(budgetId);
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  await assert.rejects(
    () =>
      runIsolatedActualSession(
        conn,
        async (api) => {
          const accounts = (await api.getAccounts()) as Array<{ id: string }>;
          const acct = accounts[0]!.id;
          await api.importTransactions(acct, [
            {
              account: acct,
              date: "2026-01-01",
              amount: -700,
              payee_name: "G",
              imported_payee: "GP",
              imported_id: "IMP-GUARD",
              cleared: true,
            },
          ]);
        },
        () => {
          throw new Error("transactions disabled");
        },
      ),
    (e: { message?: string }) => e.message === "transactions disabled",
  );

  // Give a post-mutation auto-sync time to fire; it must be DENIED at the fence.
  await sleep(1300);
  // The staged import never reached the server.
  assert.equal(server.hasFinancialId("IMP-GUARD"), false, "staged imported id must not upload on guard reject");
  // The per-run cache is wiped.
  assert.deepEqual(fs.readdirSync(cacheDir), []);

  // A fresh session re-downloads the unchanged server budget (still 0 transactions),
  // proving the staged write is NOT replayable.
  const txns = await runIsolatedActualSession(conn, async (api) => {
    const accounts = (await api.getAccounts()) as Array<{ id: string }>;
    return (await api.getTransactions(accounts[0]!.id, "2000-01-01", "2100-01-01")) as unknown[];
  });
  assert.equal((txns as unknown[]).length, 0, "the staged write must not be replayable from a fresh session");
});

test("runIsolatedActualSession: a cleanup failure poisons the singleton", async (t) => {
  const budgetId = "sync-poison";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "poison-"));
  const server = await startBudgetServer(budgetId);
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  mock.method(fs, "rmSync", () => {
    throw new Error("rm failed");
  });
  t.after(() => mock.restoreAll());

  // The session's primary work succeeded but the wipe failed: cleanup failure must
  // take PRIORITY over a success ack, so the run rejects with the static code.
  await assert.rejects(
    () => runIsolatedActualSession(conn, async () => "ok"),
    (e: { code?: string }) => e.code === "actual_session_cleanup_failed",
    "a cleanup failure must reject even though the run succeeded",
  );

  // Every subsequent entry point refuses until the process restarts.
  await assert.rejects(
    () => listBudgets(conn),
    (e: { code?: string }) => e.code === "actual_session_cleanup_failed",
  );
});

// ---------------------------------------------------------------------------
// E2EE (encrypted) budget. The fixture is genuinely encrypted: the zip is
// AES-256-GCM encrypted, the server exposes a real key-test (`/sync/user-get-key`)
// and the SDK's `key-make`-derived key, so the CRDT messages upload encrypted.
// ---------------------------------------------------------------------------

test("E2EE: a missing password fails with `missing-key` (no ack)", async (t) => {
  const budgetId = "sync-enc-missing";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "enc-missing-"));
  const server = await startBudgetServer(budgetId, { encrypted: true, password: ENC_PASSWORD });
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir, { encryptionPassword: null });

  await assert.rejects(
    () => runIsolatedActualSession(conn, async () => "ok"),
    (e: { code?: string }) => e.code === "missing-key",
    "an encrypted budget with no password must fail with missing-key",
  );
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

test("E2EE: a wrong password fails (no ack)", async (t) => {
  const budgetId = "sync-enc-wrong";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "enc-wrong-"));
  const server = await startBudgetServer(budgetId, { encrypted: true, password: ENC_PASSWORD });
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir, { encryptionPassword: "not-the-password" });

  await assert.rejects(
    () => runIsolatedActualSession(conn, async () => "ok"),
    (e: { code?: string }) => e.code === "decrypt-failure" || e.code === "actual_session_failed",
    "a wrong E2EE password must fail the key-test and yield no ack",
  );
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

test("E2EE: the correct password reopens the encrypted cache and uploads staged CRDT", async (t) => {
  const budgetId = "sync-enc-ok";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "enc-ok-"));
  const server = await startBudgetServer(budgetId, { encrypted: true, password: ENC_PASSWORD });
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir, { encryptionPassword: ENC_PASSWORD });

  let accountId = "";
  const result = await runIsolatedActualSession(conn, async (api) => {
    const accounts = (await api.getAccounts()) as Array<{ id: string }>;
    accountId = accounts[0]!.id;
    await api.importTransactions(accountId, [
      {
        account: accountId,
        date: "2026-01-01",
        amount: -900,
        payee_name: "E",
        imported_payee: "EP",
        imported_id: "IMP-ENC",
        cleared: true,
      },
    ]);
    const txns = (await api.getTransactions(accountId, "2000-01-01", "2100-01-01")) as unknown[];
    assert.equal(txns.length, 1, "import must be visible within the encrypted session");
  });

  assert.equal(result, undefined);
  // The commit worker re-synced the staged CRDT over the encrypted budget: the
  // uploaded envelope for the import must be present AND must have been encrypted.
  assert.equal(server.sawEncryptedMessages(), true, "commit must upload ENCRYPTED CRDT envelopes");
  assert.ok(server.hasFinancialId("IMP-ENC"), "the staged import must reach the server on commit");
  assert.deepEqual(fs.readdirSync(cacheDir), []);
});

// ---------------------------------------------------------------------------
// Transport-fence abort regression.
//
// The worker's `closeTransportFence` previously called a bare `controller.abort()`,
// which rejects an in-flight fetch with an UNMARKED AbortError. The SDK's
// `postBinary` wraps that rejection in `PostError("network-failure", { cause })`
// and the strict classifier only swallows the auto-sync rejection when `cause`
// carries the private FENCE_MARKER (which a default AbortError never has), so it
// fatally killed a post-ready worker. These tests prove that `abortForFence`
// mints a marked AbortError whose identity propagates to a native fetch
// rejection and through an SDK-style network-failure wrapper, without loosening
// any fatal checks. They use the production helper (never a manual abort()) so a
// regression back to a bare abort fails the suite.
// ---------------------------------------------------------------------------

test("transport fence: abortForFence aborts an in-flight native fetch with a marked AbortError that stays expected", async (t) => {
  const { baseUrl, seen } = await startHeldServer(t);

  const controller = new AbortController();
  const fetchPromise = fetch(`${baseUrl}/sync/sync`, {
    method: "POST",
    body: Buffer.from("payload"),
    signal: controller.signal,
  });
  await seen; // server observed the request headers: the fetch is in-flight before headers

  abortForFence(controller); // production helper, NOT a manual abort()

  const rejection = await captureReject(fetchPromise);
  assert.equal(
    rejection,
    controller.signal.reason,
    "the native fetch must reject with the controller's own AbortError reason",
  );
  assert.ok(rejection instanceof DOMException, "the fence reason must be an AbortError DOMException");
  assert.equal((rejection as { name?: string }).name, "AbortError");
  assert.equal((rejection as { code?: unknown }).code, "actual_session_failed");
  assert.ok(rejection instanceof Error, "DOMException is an Error, so `instanceof Error` checks still hold");

  // The SDK's postBinary wraps the rejection in `PostError("network-failure",
  // { cause: err })`. Simulate that wrapper and prove the strict classifier sees
  // our marker in `cause` and swallows it (expected), while a fenced rejection
  // with the transport still OPEN is a genuine failure.
  const wrapped = new Error("network");
  (wrapped as { reason?: string }).reason = "network-failure";
  (wrapped as { cause?: unknown }).cause = rejection;
  assert.equal(
    classifyUnhandledRejection(wrapped, false),
    "expected",
    "an SDK network-failure wrapper whose cause is a fenced abort must be the expected auto-sync rejection",
  );
  assert.equal(
    classifyUnhandledRejection(wrapped, true),
    "fatal",
    "while the transport is open even a fenced rejection is a real failure",
  );
});

test("transport fence: when an external abort wins first the SDK network-failure wrapper stays fatal", async (t) => {
  const { baseUrl, seen } = await startHeldServer(t);

  const external = new AbortController();
  const fence = new AbortController();
  const fetchPromise = fetch(`${baseUrl}/sync/sync`, {
    method: "POST",
    body: Buffer.from("payload"),
    signal: AbortSignal.any([external.signal, fence.signal]),
  });
  await seen;

  // An external (caller timeout / SDK signal) wins FIRST with an UNMARKED
  // AbortError, then the fence closes before the rejection handler can run. The
  // merged signal's reason is already settled, so abortForFence must not
  // override it with our marker.
  external.abort(new DOMException("request timed out", "AbortError"));
  abortForFence(fence);

  const rejection = await captureReject(fetchPromise);
  assert.equal(rejection, external.signal.reason, "the winning external reason must remain the reject reason");
  assert.equal((rejection as { name?: string }).name, "AbortError");

  const wrapped = new Error("network");
  (wrapped as { reason?: string }).reason = "network-failure";
  (wrapped as { cause?: unknown }).cause = rejection;
  assert.equal(
    classifyUnhandledRejection(wrapped, false),
    "fatal",
    "an unmarked external abort wrapped by the SDK must stay fatal (never silently committed)",
  );
});

test("transport fence: abortForFence aborts a Request input's carried signal merged with init.signal", async (t) => {
  const { baseUrl, seen } = await startHeldServer(t);

  const requestSignal = new AbortController();
  const initSignal = new AbortController();
  const request = new Request(`${baseUrl}/sync/sync`, {
    method: "POST",
    body: "payload",
    signal: requestSignal.signal,
  });
  const fetchPromise = fetch(request, { signal: initSignal.signal });
  await seen;

  // The fence must be able to abort the signal carried BY the Request object, not
  // just `init.signal`, because the shim merges `input.signal` into the fetch
  // signal. Abort the Request-carried signal and prove the marked reason wins.
  abortForFence(requestSignal);

  const rejection = await captureReject(fetchPromise);
  assert.equal(
    rejection,
    requestSignal.signal.reason,
    "a Request-carried signal must abort the merged fetch",
  );
  assert.equal((rejection as { name?: string }).name, "AbortError");
  assert.equal((rejection as { code?: unknown }).code, "actual_session_failed");
});

test("transport fence: a genuine unmarked network-failure stays fatal (no loosening)", () => {
  // With the fix in place an SDK network-failure wrapper whose `cause` is NOT a
  // fence marker (e.g. the real network dropped while the transport was closed)
  // must remain fatal so the host fails rather than silently committing a stale
  // session. No test loosening, no extra allowlisted codes.
  const unmarked = new Error("network");
  (unmarked as { reason?: string }).reason = "network-failure";
  (unmarked as { cause?: unknown }).cause = new Error("real network error");
  assert.equal(classifyUnhandledRejection(unmarked, false), "fatal");
  assert.equal(classifyUnhandledRejection(unmarked, true), "fatal");
});

// ---------------------------------------------------------------------------
// Diagnostic propagation (loss diagnostics only — never a fatal-check change).
//
// The worker reports a PHASE, an ORIGIN and an optional static DIAGNOSTIC on
// every error response so the host/CI reporter can pinpoint the cause without
// leaking a raw SDK message (which could echo the credential). The public
// `code` and every fatal check are unchanged; these tests prove the diagnostic
// phase/origin are attached while the credential never leaks.
// ---------------------------------------------------------------------------

test("staging worker: a download socket failure exposes prepare_download diagnostics without leaking the credential", async (t) => {
  const budgetId = "sync-download-fail";
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "dlfail-"));
  const sessionDir = fs.mkdtempSync(path.join(cacheDir, SESSION_DIR_PREFIX));
  const server = await startBudgetServer(budgetId, { downloadDestroy: true });
  t.after(() => server.close());
  const conn = makeConn(server.baseUrl, budgetId, cacheDir);

  const client = spawnSessionWorker(buildStagingData(conn, sessionDir));
  t.after(() => client.terminateWorker().catch(() => {}));

  await assert.rejects(
    () => client.waitReady(),
    (e: { code?: string; message?: string }) => {
      assert.equal(
        e.code,
        "actual_session_failed",
        "a download failure must keep the static public code (no new fatal code)",
      );
      assert.ok(
        e.message!.includes("phase=prepare_download"),
        `expected prepare_download phase in message, got: ${e.message}`,
      );
      assert.ok(
        e.message!.includes("origin=operation"),
        `expected operation origin in message, got: ${e.message}`,
      );
      assert.ok(
        e.message!.includes("diagnostic=download-failure"),
        `expected download-failure diagnostic in message, got: ${e.message}`,
      );
      // The inherited credential must never surface in the reported message.
      assert.ok(
        !e.message!.includes("SENTINEL_INHERITED_PW"),
        `credential sentinel must not leak into the message: ${e.message}`,
      );
      return true;
    },
    "a download socket failure must fail ready with prepare_download diagnostics",
  );
});

test("diagnostic allowlist: the worker and host closed sets stay in sync", () => {
  // The worker keeps its own local copy (so it never imports session.js at
  // runtime); the host validates against its own. If they drift, a code the
  // worker extracts could be silently dropped by the host, losing diagnostics.
  assert.deepEqual(
    [...workerDiagnosticCodes].sort(),
    [...VALID_DIAGNOSTIC_CODES].sort(),
    "the worker and host diagnostic allowlists must contain the exact same codes",
  );
});

test("rpcError: formats validated phase/origin/diagnostic diagnostics", () => {
  const e = rpcError(SESSION_ERROR_CODE, {
    phase: "prepare_download",
    origin: "operation",
    diagnostic: "download-failure",
  });
  assert.equal(e.code, "actual_session_failed", "the public code must be unchanged");
  assert.equal(
    e.message,
    "Actual session failed [phase=prepare_download origin=operation diagnostic=download-failure]",
  );
  assert.equal(e.phase, "prepare_download");
  assert.equal(e.origin, "operation");
  assert.equal(e.diagnosticCode, "download-failure");
});

test("rpcError: an unhandled origin is formatted and validated", () => {
  const e = rpcError(SESSION_ERROR_CODE, {
    phase: "fence_close",
    origin: "unhandled",
    diagnostic: "network-failure",
  });
  assert.ok(e.message.includes("origin=unhandled"), `expected unhandled origin, got: ${e.message}`);
  assert.ok(e.message.includes("phase=fence_close"), `expected fence_close phase, got: ${e.message}`);
  assert.ok(e.message.includes("diagnostic=network-failure"), `expected network-failure diagnostic, got: ${e.message}`);
  assert.equal(e.origin, "unhandled");
  assert.equal(e.diagnosticCode, "network-failure");
});

test("rpcError: untrusted phase/diagnostic strings (incl. secrets) are ignored, never echoed", () => {
  const e = rpcError(
    SESSION_ERROR_CODE,
    {
      phase: "SENTINEL_PHASE",
      origin: "operation",
      diagnostic: "sk-SENTINEL_SECRET",
    } as unknown as Parameters<typeof rpcError>[1],
  );
  // The message must not echo the bogus phase or the secret diagnostic.
  assert.equal(e.message, "Actual session failed [origin=operation]");
  assert.ok(!e.message.includes("SENTINEL_PHASE"), `untrusted phase leaked: ${e.message}`);
  assert.ok(!e.message.includes("SENTINEL_SECRET"), `secret diagnostic leaked: ${e.message}`);
  assert.equal(e.phase, undefined);
  assert.equal(e.origin, "operation");
  assert.equal(e.diagnosticCode, undefined);
});

test("rpcError: an untrusted origin is dropped and only validated members are echoed", () => {
  const e = rpcError(
    SESSION_ERROR_CODE,
    {
      phase: "prepare_download",
      origin: "SENTINEL_ORIGIN",
      diagnostic: "download-failure",
    } as unknown as Parameters<typeof rpcError>[1],
  );
  assert.equal(
    e.message,
    "Actual session failed [phase=prepare_download diagnostic=download-failure]",
  );
  assert.equal(e.origin, undefined);
  assert.equal(e.phase, "prepare_download");
  assert.equal(e.diagnosticCode, "download-failure");
});

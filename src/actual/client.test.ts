import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-actual-client-test-"));

process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.ACTUAL_SERVER_URL ??= "https://budget.example.com";
process.env.ACTUAL_SERVER_PASSWORD ??= "actual-pw";
process.env.ACTUAL_SERVER_API_KEY ??= "";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const { encrypt } = await import("../crypto/tokens.js");

// @actual-app/api captures `globalThis.fetch` at module load, so any network
// stub must be installed before the SDK is imported (which the import below
// triggers). The real SDK is only exercised by the credential-leak test below,
// which drives a failing server password login.
const sdkFetchUrls: string[] = [];
let sdkLoginSeen = false;
const sdkFetchStub: typeof globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
  const url =
    typeof input === "string" ? input : String(input instanceof URL ? input.href : (input as Request).url);
  sdkFetchUrls.push(url);
  if (url.endsWith("/account/login")) sdkLoginSeen = true;
  // An application error. The SDK logs the request body (which holds the server
  // password) when a call fails; with `verbose: false` that must be suppressed.
  return new Response(
    JSON.stringify({ data: null, error: { message: "bad password", reason: "invalid-password" } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}) as typeof globalThis.fetch;
globalThis.fetch = sdkFetchStub;

const { buildInitOptions, connectionForProfile, listBudgets, withActual } = await import("./client.js");
import type { ActualApi, ActualConnection } from "./client.js";

const serverUrl = "https://budget.example.com";

function fakeApi(methods: Partial<ActualApi>): ActualApi {
  return methods as unknown as ActualApi;
}

test("buildInitOptions: password mode sets only `password`, never `sessionToken`", () => {
  const opts = buildInitOptions(
    { serverUrl, authMethod: "password", credential: "pw-secret" },
    "/cache",
  );
  assert.deepEqual(opts, { serverURL: serverUrl, dataDir: "/cache", verbose: false, password: "pw-secret" });
  assert.equal("sessionToken" in (opts as object), false);
});

test("buildInitOptions: API-key mode sets only `sessionToken`, never `password`", () => {
  const opts = buildInitOptions(
    { serverUrl, authMethod: "apikey", credential: "key-secret" },
    "/cache",
  );
  assert.deepEqual(opts, { serverURL: serverUrl, dataDir: "/cache", verbose: false, sessionToken: "key-secret" });
  assert.equal("password" in (opts as object), false);
});

test("buildInitOptions: API-key mode canonicalizes serverURL; password mode keeps it byte-for-byte", () => {
  const raw = "https://user:pass@BUDGET.EXAMPLE:443/actual///?x=1#frag";
  const apiKeyOpts = buildInitOptions({ serverUrl: raw, authMethod: "apikey", credential: "key" }, "/cache") as {
    serverURL?: string;
  };
  // Userinfo/query/fragment stripped, host lowercased, default port removed,
  // trailing slashes dropped: only the canonical origin + path remain.
  assert.equal(apiKeyOpts.serverURL, "https://budget.example/actual");

  const passwordOpts = buildInitOptions({ serverUrl: raw, authMethod: "password", credential: "pw" }, "/cache") as {
    serverURL?: string;
  };
  assert.equal(passwordOpts.serverURL, raw);
});

test("connectionForProfile: decrypts the credential and carries auth_method through", () => {
  const conn = connectionForProfile({
    id: 1,
    owner_user_id: 1,
    name: "Home",
    server_url: serverUrl,
    budget_id: "sync-1",
    server_password_enc: encrypt("my-api-key"),
    auth_method: "apikey",
    encryption_password_enc: null,
    created_at: 0,
    updated_at: 0,
  });
  assert.equal(conn.serverUrl, serverUrl);
  assert.equal(conn.authMethod, "apikey");
  assert.equal(conn.credential, "my-api-key");
  assert.equal(conn.encryptionPassword, null);
});

test("listBudgets: API-key mode inits with only sessionToken", async () => {
  const seen: unknown[] = [];
  const api = fakeApi({
    init: async (opts) => {
      seen.push(opts);
    },
    getBudgets: async () => [{ groupId: "g1", name: "Budget", hasKey: false }],
    shutdown: async () => {},
  });
  const budgets = await listBudgets(
    { serverUrl, authMethod: "apikey", credential: "SENTINEL_KEY", cacheDir: path.join(tmpDir, "b1") },
    api,
  );
  assert.equal(budgets.length, 1);
  assert.equal(budgets[0]!.syncId, "g1");
  assert.equal(seen.length, 1);
  const initOpts = seen[0] as { sessionToken?: string; password?: string };
  assert.equal(initOpts.sessionToken, "SENTINEL_KEY");
  assert.equal(initOpts.password, undefined);
});

test("listBudgets: password mode inits with only password", async () => {
  const seen: unknown[] = [];
  const api = fakeApi({
    init: async (opts) => {
      seen.push(opts);
    },
    getBudgets: async () => [],
    shutdown: async () => {},
  });
  await listBudgets(
    { serverUrl, authMethod: "password", credential: "SENTINEL_PW", cacheDir: path.join(tmpDir, "b2") },
    api,
  );
  const initOpts = seen[0] as { sessionToken?: string; password?: string };
  assert.equal(initOpts.password, "SENTINEL_PW");
  assert.equal(initOpts.sessionToken, undefined);
});

test("withActual: passes only sessionToken in API-key mode and keeps E2EE to downloadBudget", async () => {
  const seen: Array<[string, unknown, unknown]> = [];
  const api = fakeApi({
    init: async (opts) => {
      seen.push(["init", opts, undefined]);
    },
    downloadBudget: async (id, opts) => {
      seen.push(["download", id, opts]);
    },
    sync: async () => {
      seen.push(["sync", undefined, undefined]);
    },
    shutdown: async () => {},
  });
  const conn: ActualConnection = {
    serverUrl,
    authMethod: "apikey",
    credential: "SENTINEL_KEY",
    budgetId: "sync-e2ee",
    encryptionPassword: "e2ee-pass",
    cacheDir: path.join(tmpDir, "c1"),
  };
  const result = await withActual(conn, (given) => (given === api ? "same-api" : "wrong"), api);
  assert.equal(result, "same-api");
  const initOpts = seen.find(([k]) => k === "init")![1] as { sessionToken?: string; password?: string };
  assert.equal(initOpts.sessionToken, "SENTINEL_KEY");
  assert.equal(initOpts.password, undefined);
  const download = seen.find(([k]) => k === "download")!;
  assert.equal(download[1], "sync-e2ee");
  assert.deepEqual(download[2], { password: "e2ee-pass" });
  assert.ok(seen.some(([k]) => k === "sync"));
});

test("withActual: calls downloadBudget without options when no E2EE password is set", async () => {
  const seen: Array<[string, unknown, unknown]> = [];
  const api = fakeApi({
    init: async (opts) => {
      seen.push(["init", opts, undefined]);
    },
    downloadBudget: async (id, opts) => {
      seen.push(["download", id, opts]);
    },
    sync: async () => {
      seen.push(["sync", undefined, undefined]);
    },
    shutdown: async () => {},
  });
  const conn: ActualConnection = {
    serverUrl,
    authMethod: "password",
    credential: "SENTINEL_PW",
    budgetId: "sync-plain",
    encryptionPassword: null,
    cacheDir: path.join(tmpDir, "c2"),
  };
  await withActual(conn, async () => "ok", api);
  const initOpts = seen.find(([k]) => k === "init")![1] as { sessionToken?: string; password?: string };
  assert.equal(initOpts.password, "SENTINEL_PW");
  assert.equal(initOpts.sessionToken, undefined);
  const download = seen.find(([k]) => k === "download")!;
  assert.equal(download[1], "sync-plain");
  assert.equal(download[2], undefined);
});

test("withActual: a throwing beforeSync guard prevents api.sync and still shuts down", async () => {
  const seen: Array<[string, unknown]> = [];
  const api = fakeApi({
    init: async (opts) => {
      seen.push(["init", opts]);
    },
    downloadBudget: async () => {
      seen.push(["download", undefined]);
    },
    sync: async () => {
      seen.push(["sync", undefined]);
    },
    shutdown: async () => {
      seen.push(["shutdown", undefined]);
    },
  });
  const conn: ActualConnection = {
    serverUrl,
    authMethod: "password",
    credential: "SENTINEL_PW",
    budgetId: "sync-guard",
    encryptionPassword: null,
    cacheDir: path.join(tmpDir, "c3"),
  };

  let rejected: Error | undefined;
  await withActual(
    conn,
    async () => "ok",
    api,
    () => {
      throw new Error("transactions disabled");
    },
  ).catch((e: unknown) => {
    rejected = e instanceof Error ? e : new Error(String(e));
  });

  assert.ok(rejected, "withActual must reject when beforeSync throws");
  assert.match(rejected!.message, /transactions disabled/);
  // The terminal sync write must NOT run once the guard has thrown.
  assert.equal(
    seen.some(([k]) => k === "sync"),
    false,
    "api.sync must not be called when beforeSync throws",
  );
  // Teardown must still happen (the finally block always shuts down / wipes).
  assert.equal(seen.some(([k]) => k === "shutdown"), true, "api.shutdown must still run");
  assert.ok(seen.some(([k]) => k === "init"));
  assert.ok(seen.some(([k]) => k === "download"));
});

test("listBudgets: verbose:false keeps a failing password login from echoing the credential", async () => {
  const SENTINEL = "SENTINEL_PW_9c8d7e";
  const captured: string[] = [];
  const push = (...args: unknown[]) => {
    captured.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  const originals: Array<[string, (...a: unknown[]) => void]> = [];
  for (const k of ["log", "info", "debug", "warn", "error"] as const) {
    const orig = console[k];
    originals.push([k, orig as (...a: unknown[]) => void]);
    console[k] = push as never;
  }

  sdkFetchUrls.length = 0;
  sdkLoginSeen = false;
  let rejected: Error | undefined;

  try {
    await listBudgets({
      serverUrl,
      authMethod: "password",
      credential: SENTINEL,
      cacheDir: path.join(tmpDir, "sb-sentinel"),
    }).catch((e: unknown) => {
      rejected = e instanceof Error ? e : new Error(String(e));
      throw e;
    });
    assert.fail("expected listBudgets to reject");
  } catch (e) {
    assert.ok(rejected, "listBudgets rejected");
    assert.match(rejected!.message, /Authentication failed/, `unexpected error: ${rejected!.message}`);
  } finally {
    for (const [k, orig] of originals) (console as Record<string, unknown>)[k] = orig;
  }

  assert.equal(
    sdkLoginSeen,
    true,
    `the password login auth flow ran; urls=${sdkFetchUrls.join(", ")}; fetchIsStub=${globalThis.fetch === sdkFetchStub}`,
  );

  assert.ok(
    !captured.some((line) => line.includes(SENTINEL)),
    `credential echoed to console: ${captured.join(" | ")}`,
  );
});

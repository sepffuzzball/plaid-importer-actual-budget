import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Fastify from "fastify";
import pino from "pino";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-link-logging-test-"));

// The config singleton validates env; the Plaid pages/queries modules reach the DB.
process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const { runMigrations } = await import("../db/migrate.js");
const { users } = await import("../db/queries.js");
const { registerLinkRoutes } = await import("./link.js");
const { safeErrSerializer } = await import("../plaid/errors.js");
const { plaid } = await import("../plaid/client.js");

runMigrations();

// The new Link flow rows reference the owning user; create one so the flow
// insert does not trip a FOREIGN KEY constraint.
const ownerId = users.create({ username: "link-logging-owner", passwordHash: "x", role: "member" });

const SECRET_SENTINEL = "PLAIDsecretSENTINEL_zh9x";
const TOKEN_SENTINEL = "access_token_SENTINEL_qw4r";

/** Build a Fastify/Pino app whose err serializer is the one registered in server.ts. */
function appWithRealLogger(logs: string[]) {
  const stream = { write: (chunk: string) => void logs.push(chunk) };
  const app = Fastify({
    loggerInstance: pino(
      {
        level: "info",
        serializers: { err: safeErrSerializer },
      },
      stream,
    ),
  });
  // Fastify 5: an onRequest hook must resolve (async) or call done(); a sync
  // body that returns undefined never lets the request proceed.
  app.addHook("onRequest", async (req) => {
    (req as { session?: { userId: number; authed: boolean } }).session = {
      userId: ownerId,
      authed: true,
    };
  });
  registerLinkRoutes(app);
  return app;
}

/**
 * A full nested Axios/Plaid failure shape: headers, raw `_header`, `response.config`
 * (cyclic), `cause`, and an error body whose message/display carry the sentinels.
 */
function maliciousPlaidError(): unknown {
  const err = new Error("Request failed with status code 502") as Record<string, unknown> & Error;
  err.name = "AxiosError";
  err.isAxiosError = true;
  err.code = "ERR_BAD_RESPONSE";
  const config = {
    headers: {
      "PLAID-CLIENT-ID": "client1",
      "PLAID-SECRET": SECRET_SENTINEL,
      "content-type": "application/json",
    },
    data: `{"access_token":"${TOKEN_SENTINEL}"}`,
    url: "https://sandbox.plaid.com/link/token/create",
  };
  err.config = config;
  err.request = {
    _header: `POST /link/token/create HTTP/1.1\r\nPLAID-SECRET: ${SECRET_SENTINEL}\r\nPLAID-CLIENT-ID: client1\r\n`,
  };
  err.response = {
    status: 502,
    statusText: "Bad Gateway",
    headers: { "content-type": "application/json" },
    config, // cyclic like a real Axios response.config
    data: {
      error_type: "API_ERROR",
      error_code: "PRODUCT_NOT_FOUND",
      error_message: `msg ${SECRET_SENTINEL} ${TOKEN_SENTINEL}`,
      display_message: `display ${TOKEN_SENTINEL}`,
      request_id: "req12345",
    },
  };
  err.cause = new Error(`cause ${TOKEN_SENTINEL}`);
  return err;
}

test("POST /link/token: Plaid credential-bearing failure logs only safe fields", async (t) => {
  t.after(() => mock.restoreAll());
  mock.method(plaid, "linkTokenCreate", async () => {
    throw maliciousPlaidError();
  });

  const logs: string[] = [];
  const app = appWithRealLogger(logs);
  t.after(() => app.close());

  const res = await app.inject({
    method: "POST",
    url: "/link/token",
    headers: { origin: "http://localhost:8080" },
  });

  assert.equal(res.statusCode, 502);
  // Generic response key, no sentinel, no raw Plaid message.
  assert.deepEqual(res.json(), { error: "plaid_link_token_failed" });
  assert.ok(!res.body.includes(SECRET_SENTINEL));
  assert.ok(!res.body.includes(TOKEN_SENTINEL));

  const logText = logs.join("");
  assert.ok(!logText.includes(SECRET_SENTINEL), "logs must not contain PLAID secret");
  assert.ok(!logText.includes(TOKEN_SENTINEL), "logs must not contain access token");
  // Safe code and request id survive; raw message/display/config do not.
  assert.ok(logText.includes("PRODUCT_NOT_FOUND"), "safe error code must remain");
  assert.ok(logText.includes("req12345"), "safe request id must remain");
  assert.ok(!logText.includes("error_message"), "raw error message must be stripped");
  assert.ok(!logText.includes("_header"), "raw axios _header must be stripped");
  assert.ok(!logText.includes("PLAID-SECRET"), "header key must not appear in logs");
});

test("err serializer: raw error logs are reduced to generic type plus safe fields", async (t) => {
  t.after(() => mock.restoreAll());

  const logs: string[] = [];
  const app = appWithRealLogger(logs);
  t.after(() => app.close());

  // Any code path that still logs `{ err }` (Fastify internals, scheduler, ...) is safe.
  app.log.error({ err: maliciousPlaidError() }, "manual_error_log");

  const logText = logs.join("");
  assert.ok(!logText.includes(SECRET_SENTINEL));
  assert.ok(!logText.includes(TOKEN_SENTINEL));
  assert.ok(logText.includes("AxiosError"), "generic error type kept");
  assert.ok(logText.includes("PRODUCT_NOT_FOUND"));
  assert.ok(!logText.includes("_header"));
  assert.ok(!logText.includes("config"));
  assert.ok(!logText.includes("cause"));
  assert.ok(!logText.includes("stack"));
  assert.ok(!logText.includes("message"));
});

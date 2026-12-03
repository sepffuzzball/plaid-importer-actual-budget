import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-errors-test-"));

// The sync module imports the config singleton (validates env) and the Plaid client.
process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const { safePlaidError, safeErrSerializer } = await import("./errors.js");
const { classifyPlaidError } = await import("./sync.js");

type Shape = {
  name?: string;
  isAxiosError?: boolean;
  code?: string;
  config?: unknown;
  request?: unknown;
  response?: { status?: number; data?: unknown; config?: unknown; headers?: unknown };
  cause?: unknown;
  message?: string;
  stack?: string;
};

/** A full nested shape mirroring what a real Axios/Plaid failure carries. */
function maliciousAxiosError(): Shape {
  const err = new Error("Request failed with status code 502") as Shape;
  err.name = "AxiosError";
  err.isAxiosError = true;
  err.code = "ERR_BAD_RESPONSE";
  err.config = {
    headers: {
      "PLAID-CLIENT-ID": "client1",
      "PLAID-SECRET": "secret1",
      "content-type": "application/json",
    },
    data: '{"access_token":"token1"}',
    url: "https://sandbox.plaid.com/transactions/sync",
  };
  err.request = {
    _header:
      "POST /transactions/sync HTTP/1.1\r\nPLAID-SECRET: secret1\r\nPLAID-CLIENT-ID: client1\r\n",
  };
  err.response = {
    status: 502,
    statusText: "Bad Gateway",
    headers: { "content-type": "application/json" },
    config: err.config,
    data: {
      error_type: "API_ERROR",
      error_code: "PRODUCT_NOT_FOUND",
      error_message: "message with secret1",
      display_message: "display token1",
      request_id: "req12345",
      nested: { error_code: "INNER" },
    },
  };
  err.cause = new Error("cause secret1");
  return err;
}

test("safePlaidError: extracts only primitive bounded fields, drops everything else", () => {
  const safe = safePlaidError(maliciousAxiosError());
  assert.deepEqual(safe, {
    errorType: "API_ERROR",
    code: "PRODUCT_NOT_FOUND",
    requestId: "req12345",
    status: 502,
  });
  // No nested object, no raw message/stack/display/config/request/headers/body.
  for (const key of ["message", "stack", "display_message", "config", "request", "headers", "raw"]) {
    assert.ok(!(key in safe), `safePlaidError must not copy ${key}`);
  }
});

test("safePlaidError: a nested object at error_code is ignored, not stringified", () => {
  const err = {
    response: {
      status: 502,
      data: {
        error_code: { code: "INNER" },
        error_type: "API_ERROR",
        request_id: "req12345",
      },
    },
  };
  assert.deepEqual(safePlaidError(err), {
    errorType: "API_ERROR",
    requestId: "req12345",
    status: 502,
  });
});

test("safePlaidError: malformed / non-bounded code and type are omitted", () => {
  const base = { status: 502, data: { request_id: "req12345" } };
  // Lowercase start, too long, or non-string object are all invalid.
  assert.deepEqual(safePlaidError({ response: { ...base, data: { ...base.data, error_code: "lowercase" } } }), {
    requestId: "req12345",
    status: 502,
  });
  assert.deepEqual(
    safePlaidError({ response: { ...base, data: { ...base.data, error_code: "A".repeat(81) } } }),
    { requestId: "req12345", status: 502 },
  );
  assert.deepEqual(
    safePlaidError({ response: { ...base, data: { ...base.data, error_type: "a_b" } } }),
    { requestId: "req12345", status: 502 },
  );
});

test("safePlaidError: bounding is honored — codes may be uppercase plus digits/underscore", () => {
  assert.deepEqual(
    safePlaidError({ response: { data: { error_code: "ITEM_LOGIN_REQUIRED" } } }),
    { code: "ITEM_LOGIN_REQUIRED" },
  );
  assert.deepEqual(
    safePlaidError({ response: { data: { error_code: "AB_1" } } }),
    { code: "AB_1" },
  );
});

test("safePlaidError: request_id is bounded printable alphanumeric-_", () => {
  assert.deepEqual(
    safePlaidError({ response: { data: { request_id: "req_123-aB" } } }),
    { requestId: "req_123-aB" },
  );
  // Too long.
  assert.deepEqual(
    safePlaidError({ response: { data: { request_id: "r".repeat(81) } } }),
    {},
  );
  // Non-alphanumeric punctuation is rejected.
  assert.deepEqual(
    safePlaidError({ response: { data: { request_id: "req.123" } } }),
    {},
  );
});

test("safePlaidError: status must be an integer in 100..599", () => {
  assert.deepEqual(safePlaidError({ response: { status: 100, data: {} } }), { status: 100 });
  assert.deepEqual(safePlaidError({ response: { status: 599, data: {} } }), { status: 599 });
  assert.deepEqual(safePlaidError({ response: { status: 99, data: {} } }), {});
  assert.deepEqual(safePlaidError({ response: { status: 600, data: {} } }), {});
  assert.deepEqual(safePlaidError({ response: { status: 502.5, data: {} } }), {});
  assert.deepEqual(safePlaidError({ response: { status: "502", data: {} } }), {});
});

test("safePlaidError: non-object and response-less inputs produce an empty object", () => {
  assert.deepEqual(safePlaidError("string error"), {});
  assert.deepEqual(safePlaidError(new Error("no response")), {});
  assert.deepEqual(safePlaidError({ response: null }), {});
});

test("safeErrSerializer: axios/Plaid error maps to generic type plus safe fields only", () => {
  const ser = safeErrSerializer(maliciousAxiosError());
  assert.deepEqual(ser, {
    type: "AxiosError",
    errorType: "API_ERROR",
    code: "PRODUCT_NOT_FOUND",
    requestId: "req12345",
    status: 502,
  });
  // Never leak config/request/response/cause or raw message/stack.
  for (const key of [
    "message",
    "stack",
    "config",
    "request",
    "response",
    "headers",
    "cause",
    "raw",
    "isAxiosError",
  ]) {
    assert.ok(!(key in ser), `serializer must not copy ${key}`);
  }
});

test("safeErrSerializer: unknown error maps to a generic type with no message/stack", () => {
  const ser = safeErrSerializer(new TypeError("boom with secret"));
  assert.deepEqual(ser, { type: "TypeError" });
  assert.ok(!("message" in ser));
  assert.ok(!("stack" in ser));
});

test("safeErrSerializer: non-object input becomes a generic Error type", () => {
  assert.deepEqual(safeErrSerializer("oops"), { type: "Error" });
});

test("classifyPlaidError: returns a validated primitive code, never an object", () => {
  assert.equal(classifyPlaidError(maliciousAxiosError()), "PRODUCT_NOT_FOUND");
  assert.equal(classifyPlaidError({ response: { data: { error_code: "ITEM_LOGIN_REQUIRED" } } }), "ITEM_LOGIN_REQUIRED");
});

test("classifyPlaidError: malformed object code and missing response fall back to unknown", () => {
  // A nested object at error_code must not be persisted as a reason.
  assert.equal(classifyPlaidError({ response: { data: { error_code: { code: "X" } } } }), "unknown");
  assert.equal(classifyPlaidError(new Error("no response")), "unknown");
  assert.equal(classifyPlaidError(undefined), "unknown");
});

// ── C. Bounded raw-JSON response decoding (string / Buffer / ArrayBuffer) ───

test("safePlaidError: decodes a bounded raw JSON string in response.data before extraction", () => {
  const raw = JSON.stringify({
    error_type: "API_ERROR",
    error_code: "PRODUCT_NOT_FOUND",
    error_message: "message with secret1",
    display_message: "display with token1",
    request_id: "reqRAW1",
  });
  const safe = safePlaidError({ response: { status: 502, data: raw } });
  assert.deepEqual(safe, {
    errorType: "API_ERROR",
    code: "PRODUCT_NOT_FOUND",
    requestId: "reqRAW1",
    status: 502,
  });
  // The raw text/binary body must never surface as a scalar field.
  for (const key of ["message", "stack", "display_message", "config", "request", "headers", "raw"]) {
    assert.ok(!(key in safe), `must not copy ${key} from a raw body`);
  }
});

test("safePlaidError: decodes a bounded raw Buffer JSON body", () => {
  const buf = Buffer.from(JSON.stringify({ error_code: "ITEM_LOGIN_REQUIRED", request_id: "reqBUF" }), "utf8");
  assert.deepEqual(safePlaidError({ response: { status: 400, data: buf } }), {
    code: "ITEM_LOGIN_REQUIRED",
    requestId: "reqBUF",
    status: 400,
  });
});

test("safePlaidError: decodes bounded raw ArrayBuffer and typed-array JSON bodies", () => {
  const enc = new TextEncoder();
  const ab = enc.encode(JSON.stringify({ error_code: "INVALID_PRODUCT", request_id: "reqAB" })).buffer;
  assert.deepEqual(safePlaidError({ response: { status: 400, data: ab } }), {
    code: "INVALID_PRODUCT",
    requestId: "reqAB",
    status: 400,
  });
  const view = enc.encode(JSON.stringify({ error_code: "PRODUCT_NOT_FOUND", request_id: "reqVIEW" }));
  assert.deepEqual(safePlaidError({ response: { status: 400, data: view } }), {
    code: "PRODUCT_NOT_FOUND",
    requestId: "reqVIEW",
    status: 400,
  });
});

test("safePlaidError: an oversized raw body (>64KiB) falls back to the safe empty set", () => {
  const pad = "x".repeat(64 * 1024);
  const big = JSON.stringify({ error_code: "PRODUCT_NOT_FOUND", request_id: "reqBig", pad });
  assert.ok(Buffer.byteLength(big, "utf8") > 64 * 1024);
  // Status (on response) survives; the oversized data body is dropped.
  assert.deepEqual(safePlaidError({ response: { status: 502, data: big } }), { status: 502 });
  for (const key of ["code", "requestId", "message", "raw"]) {
    assert.ok(!(key in safePlaidError({ response: { status: 502, data: big } })));
  }
});

test("safePlaidError: an unparseable/binary raw body never leaks as text", () => {
  // Not JSON, and not an object: the code/requestId must be absent and no raw
  // text is returned in any field.
  assert.deepEqual(safePlaidError({ response: { status: 502, data: "%PDF-1.4 not json" } }), {
    status: 502,
  });
  assert.deepEqual(safePlaidError({ response: { status: 415, data: "" } }), { status: 415 });
});

test("safePlaidError: a malicious Axios raw JSON body keeps only allowlisted fields", () => {
  const raw = JSON.stringify({
    error_type: "API_ERROR",
    error_code: "PRODUCT_NOT_FOUND",
    error_message: "message with secret1",
    display_message: "display token1",
    request_id: "req12345",
    nested: { error_code: "INNER" },
  });
  const err = {
    name: "AxiosError",
    isAxiosError: true,
    code: "ERR_BAD_RESPONSE",
    config: { headers: { "PLAID-SECRET": "secret1" }, data: '{"access_token":"token1"}' },
    request: { _header: "POST ... PLAID-SECRET: secret1" },
    response: { status: 502, headers: { "content-type": "application/json" }, data: raw },
    cause: new Error("cause secret1"),
  };
  const safe = safePlaidError(err);
  assert.deepEqual(safe, {
    errorType: "API_ERROR",
    code: "PRODUCT_NOT_FOUND",
    requestId: "req12345",
    status: 502,
  });
  for (const key of ["message", "stack", "display_message", "config", "request", "headers", "cause", "raw", "isAxiosError"]) {
    assert.ok(!(key in safe), `must not copy ${key}`);
  }
});

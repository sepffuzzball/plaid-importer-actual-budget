import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-history-test-"));

// These modules import the config singleton (which validates env), so set the
// minimum env before pulling them in.
process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const {
  DEFAULT_HISTORY_DAYS,
  MAX_HISTORY_DAYS,
  MIN_HISTORY_DAYS,
  parseInitialHistoryDays,
} = await import("./history.js");

test("parseInitialHistoryDays: accepts values inside the supported range", () => {
  assert.equal(parseInitialHistoryDays("90"), 90);
  assert.equal(parseInitialHistoryDays("365"), 365);
  assert.equal(parseInitialHistoryDays("730"), 730);
});

test("parseInitialHistoryDays: bounds are inclusive", () => {
  assert.equal(parseInitialHistoryDays(String(MIN_HISTORY_DAYS)), MIN_HISTORY_DAYS);
  assert.equal(parseInitialHistoryDays(String(MAX_HISTORY_DAYS)), MAX_HISTORY_DAYS);
});

test("parseInitialHistoryDays: falls back to the default when unset", () => {
  assert.equal(parseInitialHistoryDays(undefined), DEFAULT_HISTORY_DAYS);
  assert.equal(parseInitialHistoryDays(""), DEFAULT_HISTORY_DAYS);
  assert.equal(parseInitialHistoryDays("   "), DEFAULT_HISTORY_DAYS);
});

test("parseInitialHistoryDays: falls back when out of range", () => {
  assert.equal(parseInitialHistoryDays("89"), DEFAULT_HISTORY_DAYS);
  assert.equal(parseInitialHistoryDays("731"), DEFAULT_HISTORY_DAYS);
  assert.equal(parseInitialHistoryDays("0"), DEFAULT_HISTORY_DAYS);
  assert.equal(parseInitialHistoryDays("-365"), DEFAULT_HISTORY_DAYS);
});

test("parseInitialHistoryDays: falls back on non-integer input", () => {
  assert.equal(parseInitialHistoryDays("abc"), DEFAULT_HISTORY_DAYS);
  assert.equal(parseInitialHistoryDays("180.5"), DEFAULT_HISTORY_DAYS);
  assert.equal(parseInitialHistoryDays("1e3"), DEFAULT_HISTORY_DAYS); // 1000 > max
});

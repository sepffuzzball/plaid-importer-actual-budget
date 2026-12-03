import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-run-test-"));

// The module imports the config singleton (validates env) and the DB client.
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
const { plaidAccounts, plaidItems, syncAccountResults, users } = await import("../db/queries.js");
const { encrypt } = await import("../crypto/tokens.js");
const { plaid } = await import("../plaid/client.js");
const { itemProductPolicies } = await import("../products/store.js");
const { defaultFlags } = await import("../products/policy.js");
const { pulledItemsNeedingMarker, runSync } = await import("./run.js");

runMigrations();

test("pulledItemsNeedingMarker: marks pulled connections with no recorded result", () => {
  // A, B, C targeted. A errored (already has failure rows), B drained results,
  // C pulled but recorded nothing (no-op / unmapped) → only C needs a marker.
  const targets = ["A", "B", "C"];
  const errored = new Set(["A"]);
  const withResults = new Set(["B"]);

  assert.deepEqual(pulledItemsNeedingMarker(targets, errored, withResults), ["C"]);
});

test("pulledItemsNeedingMarker: none needed when every pulled item already recorded", () => {
  assert.deepEqual(
    pulledItemsNeedingMarker(["A", "B"], new Set(), new Set(["A", "B"])),
    [],
  );
});

test("pulledItemsNeedingMarker: all no-op pulls need markers", () => {
  assert.deepEqual(
    pulledItemsNeedingMarker(["A", "B"], new Set(), new Set()),
    ["A", "B"],
  );
});

test("runSync: a malformed Plaid error_code persists a primitive reason, not an object", async (t) => {
  t.after(() => mock.restoreAll());

  const userId = users.create({ username: "sync-reason", passwordHash: "x", role: "member" });
  plaidItems.upsert({
    id: "item-reason",
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("access-token"),
    ownerUserId: userId,
  });
  itemProductPolicies.initializeNew(
    "item-reason",
    "transactions",
    defaultFlags(),
    userId,
  );
  plaidAccounts.upsert({
    itemId: "item-reason",
    plaidAccountId: "acct-reason",
    name: "Checking",
    officialName: null,
    mask: null,
    type: null,
    subtype: null,
  });

  // The Plaid pull fails with a nested object at `error_code` (not a string).
  mock.method(plaid, "transactionsSync", async () => {
    const err = Object.assign(new Error("request failed"), {
      name: "AxiosError",
      response: {
        status: 500,
        data: {
          error_code: { nested: "not-a-string" },
          error_type: "API_ERROR",
          request_id: "req-reason",
        },
      },
    });
    throw err;
  });

  const res = await runSync({ triggeredBy: "manual", scope: "all", ownerUserId: userId });

  assert.equal(res.status, "failure");
  const rows = syncAccountResults.listForRun(res.runId);
  const failure = rows.find((r) => r.status === "failure");
  assert.ok(failure, "a failure result row should be recorded");
  assert.equal(failure.reason, "unknown");
  assert.equal(typeof failure.reason, "string");
});

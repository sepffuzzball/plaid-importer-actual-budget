import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Fastify from "fastify";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-sync-route-test-"));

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
const {
  users,
  plaidItems,
  plaidAccounts,
  settings,
  syncRuns,
  syncAccountResults,
  SYNC_RATELIMIT_MAX_KEY,
  SYNC_RATELIMIT_WINDOW_HOURS_KEY,
} = await import("../db/queries.js");
const { encrypt } = await import("../crypto/tokens.js");
const { plaid } = await import("../plaid/client.js");
const { registerSyncRoutes } = await import("./sync.js");
const { itemProductPolicies } = await import("../products/store.js");
const { defaultFlags } = await import("../products/policy.js");

runMigrations();

const owner = users.create({ username: "sync-route-owner", passwordHash: "x", role: "member" });
const owner2 = users.create({ username: "sync-route-owner-2", passwordHash: "x", role: "member" });

function appFor(userId: number) {
  const app = Fastify({ logger: false });
  app.addHook("onRequest", async (req) => {
    (req as { session?: { userId: number; authed: boolean } }).session = { userId, authed: true };
  });
  registerSyncRoutes(app);
  return app;
}

function addItem(itemId: string, enabled: boolean, ownerUserId: number) {
  plaidItems.upsert({
    id: itemId,
    institutionId: "ins",
    institutionName: "Test Bank",
    accessTokenEnc: encrypt("tok"),
    ownerUserId,
  });
  plaidAccounts.upsert({
    itemId,
    plaidAccountId: `${itemId}-acct`,
    name: "Checking",
    officialName: null,
    mask: null,
    type: "depository",
    subtype: "checking",
  });
  if (enabled) {
    itemProductPolicies.initializeNew(itemId, "transactions", defaultFlags(), ownerUserId);
  }
}

function mockPull() {
  mock.method(plaid, "transactionsSync", async () => ({
    data: { added: [], modified: [], removed: [], next_cursor: "c", has_more: false },
  }));
}

test("POST /sync: a Transactions-disabled item is reported as skipped, never as synced", async (t) => {
  t.after(() => mock.restoreAll());
  const app = appFor(owner);
  t.after(() => app.close());

  addItem("item-off", false, owner);
  mockPull();

  const res = await app.inject({ method: "POST", url: "/sync", headers: { origin: "http://localhost:8080" }, payload: { scope: "all" } });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.totalImported, 0);
  assert.deepEqual(body.synced, []);
  assert.deepEqual(body.skipped, [
    { itemId: "item-off", name: "Test Bank", reason: "product_disabled" },
  ]);
});

test("POST /sync: an enabled item is synced and appears in synced, with no skipped entry", async (t) => {
  t.after(() => mock.restoreAll());
  const app = appFor(owner2);
  t.after(() => app.close());

  addItem("item-on", true, owner2);
  mockPull();

  const res = await app.inject({ method: "POST", url: "/sync", headers: { origin: "http://localhost:8080" }, payload: { scope: "all" } });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.status, "success");
  assert.equal(body.totalImported, 0);
  assert.equal(body.synced.length, 1);
  assert.equal(body.synced[0].itemId, "item-on");
  assert.equal(body.synced[0].imported, 0);
  assert.deepEqual(body.skipped, []);
});

test("POST /sync: a disabled item at an already-used ceiling reports product_disabled, not rate_limited", async (t) => {
  t.after(() => mock.restoreAll());
  settings.set(SYNC_RATELIMIT_MAX_KEY, "1");
  settings.set(SYNC_RATELIMIT_WINDOW_HOURS_KEY, "24");
  const app = appFor(owner);
  t.after(() => app.close());

  addItem("item-off-ceil", false, owner);
  addItem("item-on-ceil", true, owner);

  // Both connections have already used their single in-window pull slot. Were it
  // not for the disabled-first classification, item-off-ceil would be mislabeled
  // as rate_limited at the ceiling instead of product_disabled.
  for (const itemId of ["item-off-ceil", "item-on-ceil"]) {
    const runId = syncRuns.start({ triggeredBy: "manual", scope: "all", ownerUserId: owner });
    syncRuns.finish({ id: runId, status: "success", totalImported: 0 });
    syncAccountResults.record({
      syncRunId: runId,
      plaidAccountId: `${itemId}-acct`,
      status: "success",
      txnsImported: 0,
      reason: "pulled",
      profileId: null,
    });
  }

  const res = await app.inject({ method: "POST", url: "/sync", headers: { origin: "http://localhost:8080" }, payload: { scope: "all" } });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.runId, null, "nothing should run: both connections are skipped");
  const byId = new Map(body.skipped.map((s: { itemId: string; reason: string }) => [s.itemId, s]));
  assert.equal(byId.get("item-off-ceil")?.reason, "product_disabled");
  assert.equal(byId.get("item-on-ceil")?.reason, "rate_limited");
  assert.deepEqual(body.synced, []);
  assert.equal(body.totalImported, 0);
});

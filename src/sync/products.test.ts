import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-products-test-"));

process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

import type { ActualApi } from "../actual/client.js";

// The Actual SDK is never imported in this suite. Instead the drain path injects
// a fake `ActualApi` through `runSync({ actualApi })`, so no CJS monkeypatch is
// needed. `actualHooks.sync` lets a test drive the terminal `api.sync()` callback
// (e.g. to disable a product policy during the final sync of a drain session).
const actualHooks: { sync: () => Promise<void> | void } = { sync: async () => {} };

function makeFakeActualApi(): ActualApi {
  return {
    init: async () => ({ send: async () => {} }),
    downloadBudget: async () => {},
    shutdown: async () => {},
    sync: async () => {
      await actualHooks.sync();
    },
    getTransactions: async () => [],
    getAccounts: async () => [],
    importTransactions: async () => ({ errors: [], added: ["imported-1"], updated: [] }),
    updateTransaction: async () => undefined,
    deleteTransaction: async () => undefined,
  } as unknown as ActualApi;
}

const actualApi = makeFakeActualApi();

const { runMigrations } = await import("../db/migrate.js");
const {
  plaidAccounts,
  plaidItems,
  plaidTxnEvents,
  syncAccountResults,
  users,
  profiles,
  profileAccountMappings,
  profileItemDelivery,
} = await import("../db/queries.js");
const { encrypt } = await import("../crypto/tokens.js");
const { plaid } = await import("../plaid/client.js");
const {
  itemProductPolicies,
  productActionAttempts,
} = await import("../products/store.js");
const { defaultFlags, emptyFlags } = await import("../products/policy.js");
const { runSync } = await import("./run.js");

runMigrations();

function makeItemWithAccount(ownerUserId: number, id: string): void {
  plaidItems.upsert({
    id,
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt("access-token"),
    ownerUserId,
  });
  plaidAccounts.upsert({
    itemId: id,
    plaidAccountId: `${id}-acct`,
    name: "Checking",
    officialName: null,
    mask: null,
    type: "depository",
    subtype: "checking",
  });
}

test("runSync: a Transactions-disabled item is not pulled and records nothing", async (t) => {
  t.after(() => mock.restoreAll());
  const userId = users.create({ username: "disabled", passwordHash: "x", role: "member" });
  makeItemWithAccount(userId, "item-off");
  // No policy row: fail-closed (nothing enabled).

  let pulled = 0;
  mock.method(plaid, "transactionsSync", async () => {
    pulled += 1;
    return {
      data: { added: [], modified: [], removed: [], next_cursor: "c", has_more: false },
    };
  });

  const res = await runSync({ triggeredBy: "manual", scope: "all", ownerUserId: userId, actualApi });

  assert.equal(pulled, 0, "transactionsSync must not be called for a disabled item");
  assert.equal(res.status, "success");
  assert.deepEqual(res.skippedItems, [{ itemId: "item-off", reason: "product_disabled" }]);
  assert.equal(syncAccountResults.listForRun(res.runId).length, 0);
});

test("runSync: an enabled item pulls, reserves transactions_sync, and releases it as ready", async (t) => {
  t.after(() => mock.restoreAll());
  const userId = users.create({ username: "enabled", passwordHash: "x", role: "member" });
  const itemId = "item-on";
  makeItemWithAccount(userId, itemId);
  itemProductPolicies.initializeNew(itemId, "transactions", defaultFlags(), userId);

  mock.method(plaid, "transactionsSync", async () => ({
    data: { added: [], modified: [], removed: [], next_cursor: "c1", has_more: false },
  }));

  const res = await runSync({ triggeredBy: "manual", scope: "all", ownerUserId: userId, actualApi });

  assert.equal(res.status, "success");
  const attempts = productActionAttempts.list(itemId, userId);
  const sync = attempts.find((a) => a.action === "transactions_sync");
  assert.ok(sync, "a transactions_sync attempt should be recorded");
  assert.equal(sync.state, "ready");

  // A successful no-op pull is marked so the rate limiter counts it.
  assert.equal(syncAccountResults.listForRun(res.runId).length, 1);
});

test("runSync: disabling Transactions mid-pull aborts the remaining pages (fail-closed)", async (t) => {
  t.after(() => mock.restoreAll());
  const userId = users.create({ username: "midrun", passwordHash: "x", role: "member" });
  const itemId = "item-mid";
  makeItemWithAccount(userId, itemId);
  itemProductPolicies.initializeNew(itemId, "transactions", defaultFlags(), userId);

  let calls = 0;
  mock.method(plaid, "transactionsSync", async () => {
    calls += 1;
    if (calls === 1) {
      // After the first page, the user turns Transactions off for the item.
      itemProductPolicies.set(itemId, {
        primaryProduct: "transactions",
        enabled: emptyFlags(),
        ownerUserId: userId,
      });
      return { data: { added: [], modified: [], removed: [], next_cursor: "c1", has_more: true } };
    }
    return { data: { added: [], modified: [], removed: [], next_cursor: "c2", has_more: false } };
  });

  const res = await runSync({ triggeredBy: "manual", scope: "all", ownerUserId: userId, actualApi });

  assert.equal(calls, 1, "first page runs, then the gatehook aborts before the next request");
  assert.equal(res.status, "success");
  const attempts = productActionAttempts.list(itemId, userId);
  assert.equal(attempts.find((a) => a.action === "transactions_sync")?.state, "ready");
  // No marker row: the item was skipped, not pulled.
  assert.equal(syncAccountResults.listForRun(res.runId).length, 0);
  assert.deepEqual(res.skippedItems, [{ itemId: "item-mid", reason: "product_disabled" }]);
});

test("runSync: a busy transaction attempt skips the item without pulling", async (t) => {
  t.after(() => mock.restoreAll());
  const userId = users.create({ username: "busy", passwordHash: "x", role: "member" });
  const itemId = "item-busy";
  makeItemWithAccount(userId, itemId);
  itemProductPolicies.initializeNew(itemId, "transactions", defaultFlags(), userId);

  // An in-flight running attempt (not yet expired) blocks a new paid call.
  const reserve = productActionAttempts.reserveAction({
    itemId,
    action: "transactions_sync",
    ownerUserId: userId,
  });
  assert.equal(reserve.ok, true);
  const busyAttempt = reserve.attempt.id;

  let pulled = 0;
  mock.method(plaid, "transactionsSync", async () => {
    pulled += 1;
    return {
      data: { added: [], modified: [], removed: [], next_cursor: "c", has_more: false },
    };
  });

  const res = await runSync({ triggeredBy: "manual", scope: "all", ownerUserId: userId, actualApi });

  assert.equal(pulled, 0, "a busy item must not be pulled");
  assert.equal(res.status, "success");
  const attempts = productActionAttempts.list(itemId, userId);
  assert.equal(attempts.find((a) => a.id === busyAttempt)?.state, "running");
  assert.equal(syncAccountResults.listForRun(res.runId).length, 0);
  assert.deepEqual(res.skippedItems, [{ itemId: "item-busy", reason: "busy" }]);
});

test("runSync: a disable after the FINAL page response, before the cursor write, skips the item", async (t) => {
  t.after(() => mock.restoreAll());
  const userId = users.create({ username: "finalpage", passwordHash: "x", role: "member" });
  const itemId = "item-final";
  makeItemWithAccount(userId, itemId);
  itemProductPolicies.initializeNew(itemId, "transactions", defaultFlags(), userId);

  let calls = 0;
  mock.method(plaid, "transactionsSync", async () => {
    calls += 1;
    // Disable AFTER the FINAL (only) page returns: a toggle that lands between the
    // last sync response and the cursor write, which the request gatehook cannot
    // catch. The after-response recheck must skip, not advance state.
    itemProductPolicies.set(itemId, {
      primaryProduct: "transactions",
      enabled: emptyFlags(),
      ownerUserId: userId,
    });
    return { data: { added: [], modified: [], removed: [], next_cursor: "c-final", has_more: false } };
  });

  const res = await runSync({ triggeredBy: "manual", scope: "all", ownerUserId: userId, actualApi });

  assert.equal(calls, 1);
  assert.equal(res.status, "success");
  assert.deepEqual(res.skippedItems, [{ itemId, reason: "product_disabled" }]);
  // Not pulled: no marker row, cursor not advanced.
  assert.equal(syncAccountResults.listForRun(res.runId).length, 0);
  assert.equal(plaidItems.get(itemId)?.cursor, null);
  assert.equal(plaidTxnEvents.listForItemSince(itemId, 0).length, 0);
});

test("runSync: a mixed profile with one item disabled during the last Actual sync skips only that item", async (t) => {
  t.after(() => mock.restoreAll());
  // The Actual SDK methods (`init`/`downloadBudget`/`shutdown`/`importTransactions`)
  // are already stubbed on the CJS exports at module load; only the terminal
  // `sync` hook needs a per-test override, and it is reset on teardown.
  let syncCalls = 0;
  actualHooks.sync = async () => {
    syncCalls += 1;
  };
  t.after(() => {
    actualHooks.sync = async () => {};
  });

  const userId = users.create({ username: "mixed-profile", passwordHash: "x", role: "member" });
  const profileId = profiles.create({
    ownerUserId: userId,
    name: "Mixed",
    serverUrl: "https://budget.example.com",
    budgetId: "budget-mixed",
    serverPasswordEnc: encrypt("pw"),
    encryptionPasswordEnc: null,
    authMethod: "password",
  });

  const aId = "item-a";
  const bId = "item-b";
  makeItemWithAccount(userId, aId);
  makeItemWithAccount(userId, bId);
  itemProductPolicies.initializeNew(aId, "transactions", defaultFlags(), userId);
  itemProductPolicies.initializeNew(bId, "transactions", defaultFlags(), userId);
  profileAccountMappings.upsert({ profileId, plaidAccountId: `${aId}-acct`, actualAccountId: "actual-a", actualAccountName: "A" });
  profileAccountMappings.upsert({ profileId, plaidAccountId: `${bId}-acct`, actualAccountId: "actual-b", actualAccountName: "B" });

  // A pulled transaction per item. The pull loop walks targetItemIds in
  // insertion order (A then B), so the mock keys on call count. Each txn is
  // non-pending so it passes shouldImportTxn even with pending_visible=0.
  const mkTxn = (acctId: string, txnId: string) => ({
    transaction_id: txnId,
    account_id: acctId,
    date: "2026-01-01",
    amount: 12.34,
    pending: false,
    name: "Coffee",
    merchant_name: "Coffee Shop",
  });
  let pullCalls = 0;
  mock.method(plaid, "transactionsSync", async () => {
    pullCalls += 1;
    if (pullCalls === 1) {
      return { data: { added: [mkTxn(`${aId}-acct`, "txn-a")], modified: [], removed: [], next_cursor: "cA", has_more: false } };
    }
    return { data: { added: [mkTxn(`${bId}-acct`, "txn-b")], modified: [], removed: [], next_cursor: "cB", has_more: false } };
  });

  // Disable item B during the FINAL Actual sync of ITS OWN drain session (the
  // second withActual sync call, after item A's session), so the disable lands
  // after the beforeSync guard and is only caught by the post-withActual check.
  actualHooks.sync = async () => {
    syncCalls += 1;
    if (syncCalls === 2) {
      itemProductPolicies.set(bId, {
        primaryProduct: "transactions",
        enabled: emptyFlags(),
        ownerUserId: userId,
      });
    }
  };

  const res = await runSync({ triggeredBy: "manual", scope: "all", ownerUserId: userId, actualApi });

  assert.equal(res.status, "success");
  assert.equal(res.totalImported, 1, "only item A's import counts; item B is skipped");
  assert.deepEqual(res.skippedItems, [{ itemId: bId, reason: "product_disabled" }]);

  // Item A's drain succeeded and advanced its watermark.
  assert.ok(profileItemDelivery.getWatermark(profileId, aId) > 0, "item A watermark must advance");
  // Item B was disabled mid-drain: no watermark advance, no success row, and its
  // journal is retained (never pruned) for a later resume.
  assert.equal(profileItemDelivery.getWatermark(profileId, bId), 0, "item B watermark must not advance");
  assert.equal(plaidTxnEvents.listForItemSince(bId, 0).length > 0, true, "item B journal must be retained");

  // No false "unprocessed success 0-row": only item A has a per-account result.
  const rows = syncAccountResults.listForRun(res.runId);
  assert.equal(rows.length, 1, "only item A should have a result row");
  assert.equal(rows[0]!.plaid_account_id, `${aId}-acct`);
  assert.equal(rows[0]!.txns_imported, 1);
});

test("runSync: an item disabled after its committed pull is dropped before marker/prune (unmapped, no profiles)", async (t) => {
  t.after(() => mock.restoreAll());
  const userId = users.create({ username: "unmapped-disable", passwordHash: "x", role: "member" });
  const aId = "item-unmap-a";
  const bId = "item-unmap-b";
  makeItemWithAccount(userId, aId);
  makeItemWithAccount(userId, bId);
  itemProductPolicies.initializeNew(aId, "transactions", defaultFlags(), userId);
  itemProductPolicies.initializeNew(bId, "transactions", defaultFlags(), userId);

  // No profile is connected to either item, so the drain phase is a no-op: the
  // only downstream side effects are the 0-import marker rows and the journal
  // prune. This is exactly the gap the pre-marker recheck closes.
  const mkTxn = (txnId: string, acctId: string) => ({
    transaction_id: txnId,
    account_id: acctId,
    date: "2026-01-01",
    amount: 5,
    pending: false,
    name: "x",
  });

  let pulls = 0;
  mock.method(plaid, "transactionsSync", async () => {
    pulls += 1;
    if (pulls === 1) {
      // First pull (item A) succeeds and commits its cursor/journal on its own,
      // before any disable has happened.
      return {
        data: {
          added: [mkTxn("txn-unmap-a", `${aId}-acct`)],
          modified: [],
          removed: [],
          next_cursor: "cA",
          has_more: false,
        },
      };
    }
    // Second provider response (item B): it disables item A. A's pull has already
    // committed its cursor and journal, so A is no longer eligible for any
    // downstream work but must NOT be handed a false success 0-row or be pruned.
    itemProductPolicies.set(aId, {
      primaryProduct: "transactions",
      enabled: emptyFlags(),
      ownerUserId: userId,
    });
    return {
      data: {
        added: [],
        modified: [],
        removed: [],
        next_cursor: "cB",
        has_more: false,
      },
    };
  });

  const res = await runSync({ triggeredBy: "manual", scope: "all", ownerUserId: userId, actualApi });

  assert.equal(res.status, "success");
  assert.deepEqual(res.skippedItems, [{ itemId: aId, reason: "product_disabled" }]);

  // Item A's pull already committed before the disable: cursor advanced, journal
  // retained (it must NOT be pruned even though A is now skipped).
  assert.equal(plaidItems.get(aId)?.cursor, "cA", "item A cursor advanced from its already-completed pull");
  assert.ok(plaidTxnEvents.listForItemSince(aId, 0).length > 0, "item A journal must be retained");
  assert.equal(productActionAttempts.list(aId, userId)[0]?.state, "ready");

  // Item B is unaffected: it pulled, committed its cursor, and is not skipped.
  assert.equal(plaidItems.get(bId)?.cursor, "cB");
  assert.equal(productActionAttempts.list(bId, userId)[0]?.state, "ready");
  assert.deepEqual(res.skippedItems, [{ itemId: aId, reason: "product_disabled" }]);

  // Only the still-eligible item gets a marker row; the disabled one gets none.
  const rows = syncAccountResults.listForRun(res.runId);
  assert.equal(rows.length, 1, "only the still-eligible item should get a marker row");
  assert.equal(rows[0]!.plaid_account_id, `${bId}-acct`);
});

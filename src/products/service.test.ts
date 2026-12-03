import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.ACTUAL_SERVER_PASSWORD ??= "";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-product-service-test-"));
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.ACTUAL_CACHE_DIR = path.join(tmpDir, "actual-cache");

const { runMigrations } = await import("../db/migrate.js");
const { db } = await import("../db/client.js");
const { plaidItems, plaidAccounts, users } = await import("../db/queries.js");
const { encrypt, decrypt } = await import("../crypto/tokens.js");
const {
  assetReports,
  itemProductPolicies,
  productActionAttempts,
  productSettings,
  ACTION_RUNNING_EXPIRY_MS,
} = await import("./store.js");
const { emptyFlags, defaultFlags, isValidFlags } = await import("./policy.js");
const { plaid } = await import("../plaid/client.js");
import type { ProductAdapter } from "./service.js";
const {
  createProductService,
  ProductServiceError,
  cleanupAssetReportsForDisconnect,
  defaultAdapter,
} = await import("./service.js");

runMigrations();

const OWNER = users.create({ username: "svc", passwordHash: "x", role: "admin" });
const OTHER = users.create({ username: "other", passwordHash: "x", role: "member" });
const ITEM = "item-svc";
const TOKEN = "access_token_SENTINEL_svc";
plaidItems.upsert({
  id: ITEM,
  institutionId: "ins",
  institutionName: "Bank",
  accessTokenEnc: encrypt(TOKEN),
  ownerUserId: OWNER,
});
plaidItems.setCursor(ITEM, "cursor-abc");

function allOn() {
  const flags = emptyFlags();
  for (const k of Object.keys(flags) as (keyof typeof flags)[]) flags[k] = true;
  return flags;
}

function withOnly(keys: string[]) {
  const flags = emptyFlags();
  for (const k of keys) (flags as Record<string, boolean>)[k] = true;
  return flags;
}

/** Enable everything globally and on the item so every product is actionable. */
function enableEverything() {
  const flags = allOn();
  productSettings.setGlobal(flags);
  itemProductPolicies.set(ITEM, {
    primaryProduct: "transactions",
    enabled: flags,
    ownerUserId: OWNER,
  });
}

/** Start each test from a clean, all-products-on baseline (no leaked lock/report). */
test.beforeEach(() => {
  plaidItems.setStatus(ITEM, "active");
  productSettings.setGlobal(allOn());
  itemProductPolicies.set(ITEM, {
    primaryProduct: "transactions",
    enabled: allOn(),
    ownerUserId: OWNER,
  });
  // Every account-scoped read requires at least one active owned account; a
  // single fixture account keeps the shared-item tests meaningful without a
  // per-test setUp.
  plaidAccounts.upsert({
    itemId: ITEM,
    plaidAccountId: "acct-main",
    name: "Main Checking",
    officialName: null,
    mask: "1234",
    type: "depository",
    subtype: "checking",
    persistentAccountId: null,
  });
  db().prepare("DELETE FROM product_action_attempts").run();
  db().prepare("DELETE FROM asset_reports").run();
  plaidItems.setCursor(ITEM, "cursor-abc");
});

// Never leak a module-scope mock into a later test.
test.afterEach(() => mock.restoreAll());

function clearSlots() {
  db().prepare("DELETE FROM product_action_attempts").run();
}

/** Build a mock adapter recording which provider methods were called. */
function makeAdapter(
  overrides: Partial<ProductAdapter> = {},
): { adapter: ProductAdapter; calls: string[] } {
  const calls: string[] = [];
  const base = {
    fetchLiabilities: async () => {
      calls.push("fetchLiabilities");
      return {
        data: {
          accounts: [],
          liabilities: { credit: null, mortgage: null, student: null },
        } as never,
        requestId: "req",
      };
    },
    fetchBalances: async () => {
      calls.push("fetchBalances");
      return { data: { accounts: [] } as never, requestId: "req" };
    },
    fetchRecurring: async () => {
      calls.push("fetchRecurring");
      return { data: { inflow_streams: [], outflow_streams: [] } as never, requestId: "req" };
    },
    fetchHoldings: async () => {
      calls.push("fetchHoldings");
      return { data: { accounts: [], holdings: [], securities: [] } as never, requestId: "req" };
    },
    fetchInvestmentTransactions: async () => {
      calls.push("fetchInvestmentTransactions");
      return {
        data: { accounts: [], investment_transactions: [], securities: [] } as never,
        requestId: "req",
      };
    },
    listStatements: async () => {
      calls.push("listStatements");
      return { data: { accounts: [] } as never, requestId: "req" };
    },
    downloadStatement: async () => {
      calls.push("downloadStatement");
      return { buffer: Buffer.from("%PDF-1.4 stmt"), requestId: "req" };
    },
    refreshStatements: async () => {
      calls.push("refreshStatements");
      return { requestId: "req" };
    },
    refreshTransactions: async () => {
      calls.push("refreshTransactions");
      return { requestId: "req" };
    },
    refreshInvestments: async () => {
      calls.push("refreshInvestments");
      return { requestId: "req" };
    },
    createAssetReport: async () => {
      calls.push("createAssetReport");
      return { reportId: "report-1", getToken: () => "asset_token_1", requestId: "req" };
    },
    getAssetReport: async () => {
      calls.push("getAssetReport");
      return {
        data: {
          asset_report_id: "report-1",
          date_generated: "2026-01-01",
          days_requested: 30,
          items: [],
        } as never,
        requestId: "req",
      };
    },
    downloadAssetReport: async () => {
      calls.push("downloadAssetReport");
      return { buffer: Buffer.from("%PDF-1.4 asset"), requestId: "req" };
    },
    refreshAssetReport: async () => {
      calls.push("refreshAssetReport");
      return { reportId: "report-2", getToken: () => "asset_token_2", requestId: "req" };
    },
    removeAssetReport: async () => {
      calls.push("removeAssetReport");
      return { requestId: "req" };
    },
    previewTransactions: async () => {
      calls.push("previewTransactions");
      return {
        data: {
          transactions: [],
          totalTransactions: 0,
          accounts: [],
          source: "plaid_transactions_get",
          notice: "same_transactions_source_no_missing_row_guarantee",
        } as never,
        requestId: "req",
      };
    },
  } as Partial<ProductAdapter>;
  return { adapter: { ...base, ...overrides } as ProductAdapter, calls };
}

test("balance_get: no provider call when the product is disabled", async () => {
  productSettings.setGlobal(withOnly(["transactions"]));
  itemProductPolicies.set(ITEM, {
    primaryProduct: "transactions",
    enabled: withOnly(["transactions"]),
    ownerUserId: OWNER,
  });
  const { adapter, calls } = makeAdapter();
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body?.error, "product_disabled");
  assert.deepEqual(calls, [], "no provider call when the product is disabled");
});

test("balance_get: confirmCost required and enforced before provider", async () => {
  enableEverything();
  const { adapter, calls } = makeAdapter();
  const service = createProductService(adapter);
  const missing = await service.runAction("balance_get", ITEM, OWNER, {});
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.body?.error, "invalid_request");
  assert.deepEqual(calls, [], "confirmCost failure must not reach the provider");

  const ok = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body?.state, "ready");
  assert.deepEqual(calls, ["fetchBalances"], "confirmCost true reaches the provider");
});

test("balance_get: success marks the attempt ready; a follow-up is rate-limited, not busy", async () => {
  enableEverything();
  const { adapter } = makeAdapter();
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.state, "ready");
  const attempts = productActionAttempts.list(ITEM, OWNER);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.state, "ready");

  // A second call inside the 60s balance cooldown is rate_limited (429), NOT
  // product_action_busy (429) - proving the mutex slot was released.
  const second = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(second.statusCode, 429);
  assert.equal(second.body?.error, "rate_limited");
  assert.ok(second.retryAfter !== undefined);
});

test("transactions_sync returns the fixed use_transaction_sync hint without a provider call", async () => {
  enableEverything();
  const { adapter, calls } = makeAdapter();
  const service = createProductService(adapter);
  const res = await service.runAction("transactions_sync", ITEM, OWNER, {});
  assert.equal(res.statusCode, 400);
  assert.equal(res.body?.error, "use_transaction_sync");
  assert.equal(res.body?.link, "/sync");
  assert.deepEqual(calls, [], "transactions_sync must not call any provider");
});

test("invalid action name is rejected", async () => {
  enableEverything();
  const { adapter } = makeAdapter();
  const service = createProductService(adapter);
  const res = await service.runAction("bogus_action", ITEM, OWNER, {});
  assert.equal(res.statusCode, 400);
  assert.equal(res.body?.error, "invalid_action");
});

test("upstream 429 is preserved as rate_limited with Retry-After and attempt failed", async () => {
  enableEverything();
  const { adapter } = makeAdapter({
    fetchBalances: async () => {
      const err = new Error("rate limited") as unknown as {
        response: { status: 429; headers: { "retry-after": "7" } };
      };
      (err as { response?: { status: number; headers: { "retry-after": string } } }).response = {
        status: 429,
        headers: { "retry-after": "7" },
      };
      throw err;
    },
  });
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 429);
  assert.equal(res.body?.error, "rate_limited");
  assert.ok(res.retryAfter !== undefined);
  assert.equal(res.retryAfter, 7);
  const attempts = productActionAttempts.list(ITEM, OWNER);
  assert.equal(attempts[0]?.state, "failed");
});

test("a paid-request timeout marks the attempt unconfirmed (never auto-retried)", async () => {
  enableEverything();
  const { adapter } = makeAdapter({
    fetchBalances: async () => {
      const err = new Error("timeout of 5000ms exceeded");
      (err as { code?: string }).code = "ETIMEDOUT";
      throw err;
    },
  });
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.state, "unconfirmed");
  const attempts = productActionAttempts.list(ITEM, OWNER);
  assert.equal(attempts[0]?.state, "unconfirmed");

  // A subsequent paid call must be blocked by the uncertain barrier.
  const again = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(again.statusCode, 409);
  assert.equal(again.body?.error, "unconfirmed_action");

  // Acknowledging the exact attempt releases it.
  const ack = service.acknowledgeAttempt(attempts[0]!.id, ITEM, OWNER, { confirmCost: true });
  assert.equal(ack.acknowledged, true);
  clearSlots();
  const retry = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(retry.statusCode, 200);
});

test("PRODUCT_NOT_READY maps to a sanitized 202 pending (not a 500)", async () => {
  enableEverything();
  const { adapter, calls } = makeAdapter({
    fetchBalances: async () => {
      calls.push("fetchBalances");
      throw {
        response: {
          status: 200,
          data: {
            error_type: "ITEM_ERROR",
            error_code: "PRODUCT_NOT_READY",
            error_message: "not ready",
            request_id: "req-pnr",
          },
        },
      } as never;
    },
  });
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 202);
  assert.equal(res.body?.state, "requested");
  assert.equal(res.body?.requestId, "req-pnr");
  assert.deepEqual(calls, ["fetchBalances"]);
});

test("a mutex (running same action) yields 429 product_action_busy", async () => {
  enableEverything();
  const { adapter, calls } = makeAdapter();
  const service = createProductService(adapter);
  const holder = productActionAttempts.reserveAction({
    itemId: ITEM,
    action: "balance_get",
    ownerUserId: OWNER,
  });
  assert.equal(holder.ok, true);

  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 429);
  assert.equal(res.body?.error, "product_action_busy");
  assert.deepEqual(calls, [], "a busy slot must not reach the provider");
});

test("assets_create: token is encrypted in the store and never exposed", async () => {
  enableEverything();
  const { adapter } = makeAdapter();
  const service = createProductService(adapter);
  const res = await service.runAction("assets_create", ITEM, OWNER, {
    confirmCost: true,
    daysRequested: 30,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.state, "requested");
  const dto = res.body?.data as { id: string; reportId: string };
  assert.equal(dto.reportId, "report-1");
  assert.equal("token" in (res.body?.data as object), false, "body must not expose the token");

  const row = db().prepare("SELECT token_enc FROM asset_reports WHERE report_id = ?").get("report-1") as {
    token_enc: string;
  };
  assert.notEqual(row.token_enc, "asset_token_1");
  assert.equal(decrypt(row.token_enc), "asset_token_1");
  assert.equal(assetReports.getToken(dto.id, OWNER), "asset_token_1");
});

test("assets_refresh: creates a SEPARATE parent-owned row and retains the original token", async () => {
  enableEverything();
  const { adapter } = makeAdapter({
    refreshAssetReport: async () => ({
      reportId: "report-2",
      getToken: () => "asset_token_2",
      requestId: "req2",
    }),
  });
  const service = createProductService(adapter);
  await service.runAction("assets_create", ITEM, OWNER, { confirmCost: true });
  const created = assetReports.listByOwnedItem(OWNER, ITEM);
  assert.equal(created.length, 1);
  const originalId = created[0]!.id;

  clearSlots();
  const res = await service.runAction("assets_refresh", ITEM, OWNER, {
    confirmCost: true,
    reportId: originalId,
  });
  assert.equal(res.statusCode, 200);
  const refreshed = assetReports.listByOwnedItem(OWNER, ITEM);
  // Two rows: the original and the refreshed child.
  assert.equal(refreshed.length, 2);
  const child = refreshed.find((r) => r.reportId === "report-2");
  assert.ok(child, "a separate refresh row exists");
  assert.equal(child!.parentId, originalId, "the refresh row parents to the original local id");
  // Original token is retained and still decryptable.
  assert.equal(assetReports.getToken(originalId, OWNER), "asset_token_1");
  assert.equal(assetReports.getToken(child!.id, OWNER), "asset_token_2");
});

test("assets_create: DB persist failure removes the new report; cleanup failure => unconfirmed 503", async () => {
  enableEverything();
  let removeFails = false;
  const { adapter } = makeAdapter({
    removeAssetReport: async () => {
      if (removeFails) throw new Error("cleanup failed");
      return { requestId: "rm" };
    },
  });
  const service = createProductService(adapter);

  // Simulate a DB insert failure by making the store method throw.
  mock.method(assetReports, "insert", () => {
    throw new Error("insert boom");
  });
  const res = await service.runAction("assets_create", ITEM, OWNER, {
    confirmCost: true,
    daysRequested: 30,
  });
  // Cleanup succeeds => fixed 503, attempt failed (runnable again).
  assert.equal(res.statusCode, 503);
  assert.equal(res.body?.error, "asset_report_persist_failed");
  const attempts = productActionAttempts.list(ITEM, OWNER);
  assert.equal(attempts[0]?.state, "failed");

  // Next: cleanup fails => attempt becomes unconfirmed.
  removeFails = true;
  clearSlots();
  const res2 = await service.runAction("assets_create", ITEM, OWNER, {
    confirmCost: true,
    daysRequested: 30,
  });
  assert.equal(res2.statusCode, 503);
  const attempts2 = productActionAttempts.list(ITEM, OWNER);
  // The slot was cleared before res2, so only the second attempt remains.
  assert.equal(attempts2.length, 1);
  assert.equal(attempts2[0]?.state, "unconfirmed");
  mock.restoreAll();
});

test("statements_download: unknown statement id rejects before download", async () => {
  enableEverything();
  const { adapter, calls } = makeAdapter({
    listStatements: async () => {
      calls.push("listStatements");
      return {
        data: {
          accounts: [{ account_id: "acct1", statements: [{ statement_id: "stmt-ok" }] }],
        } as never,
        requestId: "req",
      };
    },
  });
  const service = createProductService(adapter);
  const bad = await service.runAction("statements_download", ITEM, OWNER, {
    confirmCost: true,
    statementId: "stmt-missing",
  });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body?.error, "statement_not_found");
  assert.deepEqual(calls, ["listStatements"], "download must not run for a wrong statement id");

  clearSlots();
  const ok = await service.runAction("statements_download", ITEM, OWNER, {
    confirmCost: true,
    statementId: "stmt-ok",
  });
  assert.equal(ok.statusCode, 200);
  assert.ok(ok.pdf, "a PDF buffer is returned");
  assert.equal(ok.pdfFilename, "statement.pdf");
  assert.deepEqual(calls, ["listStatements", "listStatements", "downloadStatement"]);
});

test("assets_check: PRODUCT_NOT_READY returns 202 and only success marks the report ready", async () => {
  enableEverything();
  let notReady = true;
  const { adapter } = makeAdapter({
    getAssetReport: async () => {
      if (notReady) {
        notReady = false;
        throw {
          response: {
            status: 200,
            data: {
              error_type: "ITEM_ERROR",
              error_code: "PRODUCT_NOT_READY",
              request_id: "req-c",
            },
          },
        } as never;
      }
      return { data: { report: { id: "report-1" } } as never, requestId: "req-c-ok" };
    },
  });
  const service = createProductService(adapter);
  const createRes = await service.runAction("assets_create", ITEM, OWNER, { confirmCost: true });
  const reportId = (createRes.body?.data as { id: string }).id;

  const pending = await service.runAction("assets_check", ITEM, OWNER, {
    confirmCost: true,
    reportId,
  });
  assert.equal(pending.statusCode, 202);
  assert.equal(pending.body?.state, "requested");
  assert.equal(
    assetReports.getOwned(reportId, OWNER)?.state,
    "requested",
    "still requested, not marked ready",
  );

  clearSlots();
  const ok = await service.runAction("assets_check", ITEM, OWNER, { confirmCost: true, reportId });
  assert.equal(ok.statusCode, 200);
  assert.equal(assetReports.getOwned(reportId, OWNER)?.state, "ready");
});

test("investment pagination beforeRequest re-checks the effective flag and fails closed", async () => {
  enableEverything();
  let capturedBefore: (() => Promise<void> | void) | undefined;
  const { adapter } = makeAdapter({
    fetchInvestmentTransactions: async (_t, opts) => {
      capturedBefore = opts.beforeRequest;
      return { data: {} as never, requestId: "req" };
    },
  });
  const service = createProductService(adapter);
  const res = await service.runAction("investments_transactions_get", ITEM, OWNER, {
    confirmCost: true,
    startDate: "2026-01-01",
    endDate: "2026-01-31",
  });
  assert.equal(res.statusCode, 200);
  assert.ok(capturedBefore, "beforeRequest is passed to the adapter");

  // Mid-flight the Investments flag is toggled off; the recheck must fail closed.
  const flags = allOn();
  flags.investments = false;
  itemProductPolicies.set(ITEM, {
    primaryProduct: "transactions",
    enabled: flags,
    ownerUserId: OWNER,
  });
  await assert.rejects(async () => {
    capturedBefore!();
  }, (err: unknown) => {
    assert.ok(err instanceof ProductServiceError);
    assert.equal((err as ProductServiceError).statusCode, 403);
    assert.equal((err as ProductServiceError).code, "product_disabled");
    return true;
  });
});

test("consent_check: provider itemGet is parsed into only safe arrays and never exposes the token", async () => {
  enableEverything();
  const { adapter } = makeAdapter();
  const itemGet = mock.method(plaid, "itemGet", async () => ({
    data: {
      item: {
        item_id: "plaid-item-1",
        products: ["transactions", "balance"],
        available_products: ["transactions"],
        consented_products: ["transactions"],
      },
      status: { transactions: { last_successful_update: "2026-01-01" } },
      request_id: "req-consent",
    },
  }));
  const service = createProductService(adapter);
  const res = await service.runAction("consent_check", ITEM, OWNER, {});
  assert.equal(res.statusCode, 200);
  const data = res.body?.data as {
    itemId: string;
    status: unknown;
    products: { products: string[]; available: string[]; consented: string[] };
    checkedAt: number;
  };
  assert.equal(data.itemId, "plaid-item-1");
  assert.deepEqual(data.products.products, ["transactions", "balance"]);
  assert.deepEqual(data.products.available, ["transactions"]);
  assert.deepEqual(data.products.consented, ["transactions"]);
  assert.equal("token" in (res.body?.data as object), false);
  mock.restoreAll();
});

test("an action never writes to Actual or advances the item cursor", async () => {
  enableEverything();
  const { adapter } = makeAdapter();
  const service = createProductService(adapter);
  const before = {
    syncRuns: (db().prepare("SELECT COUNT(*) c FROM sync_runs").get() as { c: number }).c,
  };
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 200);
  const after = {
    syncRuns: (db().prepare("SELECT COUNT(*) c FROM sync_runs").get() as { c: number }).c,
  };
  assert.equal(after.syncRuns, before.syncRuns, "no local sync_run is created");
  const row = db().prepare("SELECT cursor FROM plaid_items WHERE id = ?").get(ITEM) as {
    cursor: string;
  };
  assert.equal(row.cursor, "cursor-abc", "the /transactions cursor is untouched");
});

test("accountIds must be owned active accounts of the item", async () => {
  enableEverything();
  plaidAccounts.upsert({
    itemId: ITEM,
    plaidAccountId: "acct-owned",
    name: "Checking",
    officialName: null,
    mask: null,
    type: "depository",
    subtype: "checking",
    persistentAccountId: null,
  });
  const { adapter, calls } = makeAdapter();
  const service = createProductService(adapter);
  const bad = await service.runAction("balance_get", ITEM, OWNER, {
    confirmCost: true,
    accountIds: ["acct-not-mine"],
  });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body?.error, "invalid_account_ids");
  assert.deepEqual(calls, [], "unknown account ids are rejected before the provider");

  const ok = await service.runAction("balance_get", ITEM, OWNER, {
    confirmCost: true,
    accountIds: ["acct-owned"],
  });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(calls, ["fetchBalances"]);
});

test("transactions_preview requires a date window <= 365 days and not in the future", async () => {
  enableEverything();
  const { adapter, calls } = makeAdapter();
  const service = createProductService(adapter);
  const tooWide = await service.runAction("transactions_preview", ITEM, OWNER, {
    confirmCost: true,
    startDate: "2024-01-01",
    endDate: "2026-01-01",
  });
  assert.equal(tooWide.statusCode, 400);
  assert.equal(tooWide.body?.error, "invalid_request");
  assert.deepEqual(calls, [], "invalid window must not reach the provider");

  const ok = await service.runAction("transactions_preview", ITEM, OWNER, {
    confirmCost: true,
    startDate: "2026-01-01",
    endDate: "2026-01-31",
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body?.state, "ready");
  assert.deepEqual(calls, ["previewTransactions"]);
});

test("getItemView is owner-scoped and hides the token, includes reports and attempts", async () => {
  enableEverything();
  const { adapter } = makeAdapter();
  const service = createProductService(adapter);
  await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  const view = service.getItemView(ITEM, OWNER);
  assert.equal(view.itemId, ITEM);
  assert.equal("access_token_enc" in view, false);
  assert.equal("token" in view, false);
  assert.ok(Array.isArray(view.reports));
  assert.ok(Array.isArray(view.attempts));
  assert.equal(view.attempts.length, 1);

  // Another owner cannot see the item.
  assert.throws(
    () => service.getItemView(ITEM, OTHER),
    (err: unknown) => err instanceof ProductServiceError && err.statusCode === 404,
  );
});

test("updateConfig: busy action-leader returns 409 product_policy_busy before any write", async () => {
  const { adapter } = makeAdapter();
  const service = createProductService(adapter);
  await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  const attempt = productActionAttempts.list(ITEM, OWNER)[0]!;
  assert.equal(attempt.state, "ready", "a finished read is not a running lease");

  // reserveAction is the SOLE creator of a 'running' lease: setState(..., "running")
  // is a documented no-op, so create a genuine running lease via a fresh reserve
  // on a different action (consent_check) so the global edit guard trips.
  const lease = productActionAttempts.reserveAction({
    itemId: ITEM,
    action: "consent_check",
    ownerUserId: OWNER,
  });
  assert.equal(lease.ok, true);
  const leaseId = (lease as { ok: true; attempt: { id: string } }).attempt.id;

  const flags = withOnly(["transactions"]);
  assert.throws(
    () => service.updateConfig(flags),
    (err: unknown) => {
      assert.ok(err instanceof ProductServiceError);
      assert.equal(err.statusCode, 409);
      assert.equal(err.code, "product_policy_busy");
      return true;
    },
  );
  // The flags were NOT persisted.
  assert.equal(productSettings.getGlobal().balance, true, "global still all-on");
  // Clear the running lease and retry.
  productActionAttempts.setState(leaseId, OWNER, "ready");
  const cfg = service.updateConfig(flags);
  assert.equal(cfg.globalEnabled.transactions, true);
  assert.equal(cfg.globalEnabled.balance, false);
});

test("updateItemPolicy preserves the primary product and rejects a removed item", async () => {
  enableEverything();
  const { adapter } = makeAdapter();
  const service = createProductService(adapter);
  const flags = withOnly(["transactions"]);
  const view = service.updateItemPolicy(ITEM, OWNER, flags);
  assert.equal(view.primaryProduct, "transactions", "primary product is preserved");

  // Removed item: 409.
  plaidItems.setStatus(ITEM, "removed");
  assert.throws(
    () => service.updateItemPolicy(ITEM, OWNER, flags),
    (err: unknown) => {
      assert.ok(err instanceof ProductServiceError);
      assert.equal(err.statusCode, 409);
      assert.equal(err.code, "item_removed");
      return true;
    },
  );
  plaidItems.setStatus(ITEM, "active");
});

test("assets_remove is allowed on a removed item (cleanup bypass)", async () => {
  enableEverything();
  const { adapter } = makeAdapter();
  const service = createProductService(adapter);
  const created = await service.runAction("assets_create", ITEM, OWNER, { confirmCost: true });
  const reportId = (created.body?.data as { id: string }).id;
  plaidItems.setStatus(ITEM, "removed");
  // A non-cleanup read on a removed item is 409.
  const read = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(read.statusCode, 409);
  assert.equal(read.body?.error, "item_removed");
  // assets_remove still runs.
  const removed = await service.runAction("assets_remove", ITEM, OWNER, {
    confirmCost: true,
    reportId,
  });
  assert.equal(removed.statusCode, 200);
  assert.equal((removed.body?.data as { removed: string }).removed, reportId);
  assert.equal(assetReports.getOwned(reportId, OWNER), undefined, "local row removed after provider success");
  plaidItems.setStatus(ITEM, "active");
});

test("acknowledge confirms cost and binds the attempt to the item", async () => {
  enableEverything();
  const { adapter } = makeAdapter();
  const service = createProductService(adapter);
  // A timeout leaves an unconfirmed attempt.
  const adapter2 = makeAdapter({
    fetchBalances: async () => {
      const err = new Error("timeout");
      (err as { code?: string }).code = "ETIMEDOUT";
      throw err;
    },
  }).adapter;
  const svc2 = createProductService(adapter2);
  await svc2.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  const attempt = productActionAttempts.list(ITEM, OWNER)[0]!;
  assert.equal(attempt.state, "unconfirmed");

  // Missing confirmCost => 400.
  assert.throws(
    () => service.acknowledgeAttempt(attempt.id, ITEM, OWNER, {}),
    (err: unknown) => err instanceof ProductServiceError && err.statusCode === 400,
  );
  // Wrong item => 400.
  assert.throws(
    () => service.acknowledgeAttempt(attempt.id, "other-item", OWNER, { confirmCost: true }),
    (err: unknown) => err instanceof ProductServiceError && err.code === "attempt_item_mismatch",
  );
  // Cross-owner => 404.
  assert.throws(
    () => service.acknowledgeAttempt(attempt.id, ITEM, OTHER, { confirmCost: true }),
    (err: unknown) => err instanceof ProductServiceError && err.statusCode === 404,
  );
  const ack = service.acknowledgeAttempt(attempt.id, ITEM, OWNER, { confirmCost: true });
  assert.equal(ack.acknowledged, true);
});

test("defaultFlags is transactions-only and isValidFlags rejects malformed", async () => {
  const def = defaultFlags();
  assert.equal(def.transactions, true);
  assert.equal(isValidFlags(def), true);
  assert.equal(isValidFlags({ transactions: true }), false);
});

// ── A. Ambiguous post-dispatch failures are unconfirmed, never failed ────────

test("an ECONNRESET after dispatch marks the attempt unconfirmed and exposes attemptId", async () => {
  enableEverything();
  const { adapter } = makeAdapter({
    fetchBalances: async () => {
      const err = new Error("write EPIPE");
      (err as { code?: string }).code = "ECONNRESET";
      throw err;
    },
  });
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.state, "unconfirmed");
  assert.equal(typeof res.body?.attemptId, "string");
  assert.equal(productActionAttempts.list(ITEM, OWNER)[0]?.state, "unconfirmed");
});

test("an AbortError after dispatch marks the attempt unconfirmed with attemptId", async () => {
  enableEverything();
  const { adapter } = makeAdapter({
    fetchBalances: async () => {
      const err = new Error("canceled");
      (err as { name?: string }).name = "AbortError";
      throw err;
    },
  });
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.state, "unconfirmed");
  assert.equal(typeof res.body?.attemptId, "string");
});

test("an ambiguous upstream 5xx after dispatch is unconfirmed and preserves requestId", async () => {
  enableEverything();
  const { adapter } = makeAdapter({
    fetchBalances: async () => {
      throw {
        response: {
          status: 500,
          data: { error_code: "ITEM_ERROR", request_id: "req-5xx" },
        },
      } as never;
    },
  });
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body?.state, "unconfirmed");
  assert.equal(res.body?.requestId, "req-5xx");
  assert.equal(typeof res.body?.attemptId, "string");
});

test("a definitive provider 4xx validation after dispatch is failed, not unconfirmed", async () => {
  enableEverything();
  const { adapter } = makeAdapter({
    fetchBalances: async () => {
      throw {
        response: { status: 400, data: { error_code: "INVALID_FIELD", request_id: "req-400" } },
      } as never;
    },
  });
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 502);
  assert.equal(res.body?.error, "upstream_error");
  assert.equal(res.body?.code, "INVALID_FIELD");
  assert.equal(res.body?.requestId, "req-400");
  assert.equal(productActionAttempts.list(ITEM, OWNER)[0]?.state, "failed");
});

// ── B. accountIds validation and result-side enforcement ────────────────────

test("empty accountIds:[] is rejected with 400 before any reserve or provider call", async () => {
  enableEverything();
  const { adapter, calls } = makeAdapter();
  const service = createProductService(adapter);
  const res = await service.runAction("liabilities_get", ITEM, OWNER, {
    confirmCost: true,
    accountIds: [],
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body?.error, "invalid_request");
  assert.deepEqual(calls, [], "no provider call for an empty filter");
  assert.equal(productActionAttempts.list(ITEM, OWNER).length, 0, "nothing was reserved");
});

test("accountIds supplied to an action that ignores it is rejected with 400", async () => {
  enableEverything();
  const { adapter, calls } = makeAdapter();
  const service = createProductService(adapter);
  const res = await service.runAction("statements_refresh", ITEM, OWNER, {
    confirmCost: true,
    accountIds: ["acct-main"],
    startDate: "2024-01-31",
    endDate: "2026-01-31",
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body?.error, "invalid_request");
  assert.deepEqual(calls, [], "refresh has no per-account meaning");
});

test("balance_get narrows the provider rows and preserves currency/null fields on output", async () => {
  enableEverything();
  const { adapter } = makeAdapter({
    fetchBalances: async () => ({
      data: {
        accounts: [
          {
            account_id: "acct-main",
            name: "Main",
            balances: { available: 100.5, current: 100.5, iso_currency_code: "USD" },
          },
          { account_id: "acct-other", name: "Foreign", balances: { current: null, iso_currency_code: null } },
        ],
      } as never,
      requestId: "req",
    }),
  });
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, {
    confirmCost: true,
    accountIds: ["acct-main"],
  });
  assert.equal(res.statusCode, 200);
  const accounts = (res.body?.data as { accounts: Array<Record<string, unknown>> }).accounts;
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0]?.account_id, "acct-main");
  assert.equal(
    (accounts[0]?.balances as { iso_currency_code: string }).iso_currency_code,
    "USD",
    "currency fields must survive the filter",
  );
});

test("default balance response excludes deselected and foreign accounts the provider returned", async () => {
  enableEverything();
  // A second account exists on the item but the owner deselected it.
  plaidAccounts.upsert({
    itemId: ITEM,
    plaidAccountId: "acct-hidden",
    name: "Hidden Savings",
    officialName: null,
    mask: "9999",
    type: "depository",
    subtype: "savings",
    persistentAccountId: null,
  });
  db().prepare("UPDATE plaid_accounts SET access_status = 'deselected' WHERE plaid_account_id = 'acct-hidden'").run();

  const { adapter } = makeAdapter({
    fetchBalances: async () => ({
      data: {
        accounts: [
          { account_id: "acct-main", name: "Main" },
          { account_id: "acct-hidden", name: "Hidden" },
          { account_id: "acct-foreign", name: "Foreign" },
        ],
      } as never,
      requestId: "req",
    }),
  });
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 200);
  const accounts = (res.body?.data as { accounts: Array<{ account_id: string }> }).accounts;
  assert.deepEqual(
    accounts.map((a) => a.account_id),
    ["acct-main"],
    "only the active owned account survives the default (no-accountIds) filter",
  );
});

test("an account-scoped action with no active eligible accounts returns 400 and never calls the provider", async () => {
  enableEverything();
  // Deselect EVERY account (the fixture account plus any active left by earlier
  // tests) so no active owned account remains for this item.
  db().prepare("UPDATE plaid_accounts SET access_status = 'deselected'").run();
  const { adapter, calls } = makeAdapter();
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body?.error, "invalid_request");
  assert.deepEqual(calls, [], "no paid call without an active account");
  assert.equal(productActionAttempts.list(ITEM, OWNER).length, 0, "nothing was reserved");
});

// ── D. Product not supported / products not supported -> 422 ────────────────

test("PRODUCT_NOT_SUPPORTED maps to a static 422 product_not_supported with the code", async () => {
  enableEverything();
  const { adapter } = makeAdapter({
    fetchBalances: async () => {
      throw {
        response: { status: 400, data: { error_code: "PRODUCT_NOT_SUPPORTED", request_id: "req-uns" } },
      } as never;
    },
  });
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 422);
  assert.equal(res.body?.error, "product_not_supported");
  assert.equal(res.body?.code, "PRODUCT_NOT_SUPPORTED");
  assert.equal(productActionAttempts.list(ITEM, OWNER)[0]?.state, "failed");
});

test("PRODUCTS_NOT_SUPPORTED maps to a static 422 product_not_supported with the code", async () => {
  enableEverything();
  const { adapter } = makeAdapter({
    fetchBalances: async () => {
      throw {
        response: { status: 400, data: { error_code: "PRODUCTS_NOT_SUPPORTED", request_id: "req-uns2" } },
      } as never;
    },
  });
  const service = createProductService(adapter);
  const res = await service.runAction("balance_get", ITEM, OWNER, { confirmCost: true });
  assert.equal(res.statusCode, 422);
  assert.equal(res.body?.error, "product_not_supported");
  assert.equal(res.body?.code, "PRODUCTS_NOT_SUPPORTED");
  assert.equal(productActionAttempts.list(ITEM, OWNER)[0]?.state, "failed");
});

// ── E. No-future dates and the 24 calendar-month statements window ───────────

test("investments_transactions_get rejects a future endDate", async () => {
  enableEverything();
  const { adapter, calls } = makeAdapter();
  const service = createProductService(adapter);
  const res = await service.runAction("investments_transactions_get", ITEM, OWNER, {
    confirmCost: true,
    startDate: "2024-01-01",
    endDate: "2999-12-31",
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body?.error, "invalid_request");
  assert.deepEqual(calls, [], "a future endDate must not reach the provider");
});

test("statements_refresh accepts exactly 24 calendar months (day-clamped) but rejects 25", async () => {
  enableEverything();
  const { adapter: okAdapter, calls } = makeAdapter();
  const okService = createProductService(okAdapter);
  const ok = await okService.runAction("statements_refresh", ITEM, OWNER, {
    confirmCost: true,
    startDate: "2024-01-31",
    endDate: "2026-01-31",
  });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(calls, ["refreshStatements"]);

  const { adapter: badAdapter, calls: badCalls } = makeAdapter();
  const badService = createProductService(badAdapter);
  const bad = await badService.runAction("statements_refresh", ITEM, OWNER, {
    confirmCost: true,
    startDate: "2024-01-31",
    endDate: "2026-02-01",
  });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body?.error, "invalid_request");
  assert.deepEqual(badCalls, [], "an over-wide window must not reach the provider");
});

// ── F. cleanupAssetReportsForDisconnect contract ────────────────────────────

function seedReport(reportId: string, token: string): string {
  return assetReports.insert({
    ownerUserId: OWNER,
    itemId: ITEM,
    reportId,
    token,
  }).id;
}

test("cleanup: an invalid held attempt id raises 409 invalid_cleanup_attempt", async () => {
  enableEverything();
  // A RUNNING lease for a different action is NOT a valid held assets_remove.
  const held = productActionAttempts.reserveAction({
    itemId: ITEM,
    action: "balance_get",
    ownerUserId: OWNER,
  });
  assert.equal(held.ok, true);
  await assert.rejects(
    () => cleanupAssetReportsForDisconnect(OWNER, ITEM, { heldAttemptId: (held as { attempt: { id: string } }).attempt.id }),
    (err: unknown) =>
      err instanceof ProductServiceError &&
      err.statusCode === 409 &&
      err.code === "invalid_cleanup_attempt",
  );
});

test("cleanup: a running assets_remove held lease is reused, not re-reserved", async () => {
  enableEverything();
  // A real asset report the cleanup should remove.
  const id = seedReport("report-hold", "token_hold");
  const held = productActionAttempts.reserveAction({
    itemId: ITEM,
    action: "assets_remove",
    ownerUserId: OWNER,
  }) as { ok: true; attempt: { id: string } };
  assert.equal(held.ok, true);

  const remove = mock.method(defaultAdapter, "removeAssetReport", async () => ({ requestId: "rm" }));
  const res = await cleanupAssetReportsForDisconnect(OWNER, ITEM, {
    heldAttemptId: held.attempt.id,
  });
  assert.deepEqual(res.remainingReportIds, []);
  assert.equal(assetReports.getOwned(id, OWNER), undefined, "report was removed");
  // Only the caller-held lease exists; the helper must NOT create a new one.
  const attempts = productActionAttempts.list(ITEM, OWNER);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]!.id, held.attempt.id);
  assert.equal(attempts[0]!.state, "running", "the held lease is left for the caller to finalize");
  remove.mock.restore();
});

test("cleanup: a provider removal failure retains that row and token, without aborting siblings", async () => {
  enableEverything();
  const good = seedReport("report-good", "token_good");
  const bad = seedReport("report-bad", "token_bad");
  mock.method(defaultAdapter, "removeAssetReport", async (token: string) => {
    if (token === "token_bad") throw new Error("remove failed");
    return { requestId: "rm" };
  });
  const res = await cleanupAssetReportsForDisconnect(OWNER, ITEM);
  assert.deepEqual(res.remainingReportIds, [bad]);
  assert.equal(assetReports.getOwned(good, OWNER), undefined, "good report removed");
  assert.notEqual(assetReports.getOwned(bad, OWNER), undefined, "bad report retained");
  assert.equal(assetReports.getToken(bad, OWNER), "token_bad", "token retained for retry");
});

test("cleanup: an undecryptable token keeps its row and does not abort the rest", async () => {
  enableEverything();
  const good = seedReport("report-decrypt-good", "token_good2");
  const corrupt = seedReport("report-decrypt-bad", "token_corrupt");
  // Corrupt the stored token so decrypt throws.
  db()
    .prepare("UPDATE asset_reports SET token_enc = 'not-a-valid-token' WHERE id = ?")
    .run(corrupt);
  const remove = mock.method(defaultAdapter, "removeAssetReport", async () => ({ requestId: "rm" }));
  const res = await cleanupAssetReportsForDisconnect(OWNER, ITEM);
  assert.deepEqual(res.remainingReportIds, [corrupt]);
  assert.equal(assetReports.getOwned(good, OWNER), undefined, "good report removed");
  assert.notEqual(assetReports.getOwned(corrupt, OWNER), undefined, "corrupt-token row retained");
  remove.mock.restore();
});

test("cleanup: an independent cleanup reserves assets_remove once and releases it after", async () => {
  enableEverything();
  seedReport("report-indep", "token_indep");
  mock.method(defaultAdapter, "removeAssetReport", async () => ({ requestId: "rm" }));

  const res = await cleanupAssetReportsForDisconnect(OWNER, ITEM);
  assert.deepEqual(res.remainingReportIds, []);

  const attempts = productActionAttempts.list(ITEM, OWNER);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]!.action, "assets_remove");
  assert.equal(attempts[0]!.state, "ready", "the self-held lease is released, never left running");
});

test("cleanup: a busy (denied) reservation returns ALL remaining ids with ZERO SDK calls", async () => {
  enableEverything();
  const idA = seedReport("report-deny-a", "token_da");
  const idB = seedReport("report-deny-b", "token_db");
  // A running lease on ANY action blocks the cleanup reservation (busy).
  const busy = productActionAttempts.reserveAction({
    itemId: ITEM,
    action: "balance_get",
    ownerUserId: OWNER,
  });
  assert.equal(busy.ok, true);

  let sdkCalls = 0;
  const rem = mock.method(defaultAdapter, "removeAssetReport", async () => {
    sdkCalls++;
    return { requestId: "rm" };
  });
  const res = await cleanupAssetReportsForDisconnect(OWNER, ITEM);
  assert.equal(sdkCalls, 0, "no provider SDK call when the reservation is denied");
  assert.deepEqual(res.remainingReportIds, [idA, idB], "all local rows are returned as remaining");
  assert.notEqual(assetReports.getOwned(idA, OWNER), undefined);
  assert.notEqual(assetReports.getOwned(idB, OWNER), undefined);
  rem.mock.restore();
});

test("cleanup: a rate-limited (denied) reservation returns ALL remaining ids with ZERO SDK calls", async () => {
  enableEverything();
  const idA = seedReport("report-rate-a", "token_ra");
  const idB = seedReport("report-rate-b", "token_rb");
  // Produce a RECENT FINISHED assets_remove so the next reserve is rate-limited
  // within the 5s cooldown, with no running lease to collide with.
  const lease = productActionAttempts.reserveAction({
    itemId: ITEM,
    action: "assets_remove",
    ownerUserId: OWNER,
  }) as { ok: true; attempt: { id: string } };
  assert.equal(lease.ok, true);
  productActionAttempts.setState(lease.attempt.id, OWNER, "ready");

  let sdkCalls = 0;
  const rem = mock.method(defaultAdapter, "removeAssetReport", async () => {
    sdkCalls++;
    return { requestId: "rm" };
  });
  const res = await cleanupAssetReportsForDisconnect(OWNER, ITEM);
  assert.equal(sdkCalls, 0, "no provider SDK call when rate-limited");
  assert.deepEqual(res.remainingReportIds, [idA, idB], "all local rows are returned as remaining");
  rem.mock.restore();
});

test("cleanup: a long first removal hits maxDurationMs, aborts, and never calls the second report", async () => {
  enableEverything();
  const idA = seedReport("report-slow-a", "token_sa");
  const idB = seedReport("report-slow-b", "token_sb");
  // The first removal never settles on its own: it only rejects when the
  // cleanup controller aborts it (bounded budget). The second report is never
  // reached because the abort breaks the loop before it is called.
  let sdkCalls = 0;
  const rem = mock.method(defaultAdapter, "removeAssetReport", (_token: string, options?: { signal?: AbortSignal }) => {
    sdkCalls++;
    return new Promise<{ requestId: string }>((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  });

  const res = await cleanupAssetReportsForDisconnect(OWNER, ITEM, { maxDurationMs: 20 });
  assert.equal(sdkCalls, 1, "only the first report reached the SDK before the deadline");
  assert.deepEqual(res.remainingReportIds, [idA, idB], "both local rows are retained");
  assert.notEqual(assetReports.getOwned(idA, OWNER), undefined);
  assert.notEqual(assetReports.getOwned(idB, OWNER), undefined);
  // The self-held lease is finalized (no longer running) because a row remains.
  const attempts = productActionAttempts.list(ITEM, OWNER);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]!.action, "assets_remove");
  assert.equal(attempts[0]!.state, "failed");
  rem.mock.restore();
});

test("cleanup: a held lease nearly expired stops before any SDK call", async () => {
  enableEverything();
  const id = seedReport("report-hold-expiry", "token_he");
  const held = productActionAttempts.reserveAction({
    itemId: ITEM,
    action: "assets_remove",
    ownerUserId: OWNER,
  }) as { ok: true; attempt: { id: string } };
  assert.equal(held.ok, true);
  // Backdate the running lease to leave ~4s of the 120s lease, so the cleanup
  // budget (lease expiry minus a 5s safety margin) collapses to ~0 and the loop
  // breaks before dispatching any provider request.
  db()
    .prepare("UPDATE product_action_attempts SET started_at = ? WHERE id = ?")
    .run(Date.now() - (ACTION_RUNNING_EXPIRY_MS - 4_000), held.attempt.id);

  let sdkCalls = 0;
  const rem = mock.method(defaultAdapter, "removeAssetReport", async () => {
    sdkCalls++;
    return { requestId: "rm" };
  });
  const res = await cleanupAssetReportsForDisconnect(OWNER, ITEM, {
    heldAttemptId: held.attempt.id,
  });
  assert.equal(sdkCalls, 0, "an expiring held lease must not spend budget on an SDK call");
  assert.deepEqual(res.remainingReportIds, [id], "the report is untouched");
  // Held leases are never finalized here; the caller (Link) owns the release.
  const attempt = productActionAttempts.get(held.attempt.id, OWNER);
  assert.equal(attempt?.state, "running");
  rem.mock.restore();
});

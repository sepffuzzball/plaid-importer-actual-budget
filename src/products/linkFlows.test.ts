import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Products, type LinkTokenCreateRequest } from "plaid";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-linkflows-test-"));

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
const { users, plaidItems, plaidAccounts } = await import("../db/queries.js");
const { encrypt } = await import("../crypto/tokens.js");
const { plaid } = await import("../plaid/client.js");
const {
  itemProductPolicies,
  productLinkFlows,
} = await import("./store.js");
const { defaultFlags } = await import("./policy.js");
const { createLinkFlow, completeLinkFlow, ProductLinkFlowError } = await import("./linkFlows.js");

runMigrations();

function makeUser(): number {
  return users.create({ username: `lf-${Math.random().toString(36).slice(2)}`, passwordHash: "x", role: "member" });
}

function makeItem(ownerUserId: number, opts: { accessToken?: string; id?: string } = {}): string {
  const id = opts.id ?? `item-${Math.random().toString(36).slice(2)}`;
  plaidItems.upsert({
    id,
    institutionId: "ins",
    institutionName: "Bank",
    accessTokenEnc: encrypt(opts.accessToken ?? "access-token"),
    ownerUserId,
  });
  return id;
}

interface CapturedTokenRequest extends LinkTokenCreateRequest {
  confirm_cost?: boolean;
}

function captureLinkToken(): () => CapturedTokenRequest {
  let captured: CapturedTokenRequest | undefined;
  mock.method(plaid, "linkTokenCreate", async (req: CapturedTokenRequest) => {
    captured = req;
    return { data: { link_token: "link-sandbox-test" } };
  });
  return () => {
    assert.ok(captured, "linkTokenCreate was not called");
    return captured;
  };
}

/** Mock the provider endpoints used by exchangePublicToken. */
function mockExchangeSuccess(itemId: string, accessToken: string, accounts: object[] = []): void {
  mock.method(plaid, "itemPublicTokenExchange", async () => ({
    data: { public_token: "pub", access_token: accessToken, item_id: itemId },
  }));
  mock.method(plaid, "accountsGet", async () => ({ data: { accounts } }));
  mock.method(plaid, "itemGet", async () => ({
    data: { item: { item_id: itemId, institution_id: "ins" } },
  }));
  mock.method(plaid, "institutionsGetById", async () => ({
    data: { institution: { name: "Bank" } },
  }));
}

// ── createLinkFlow: new ────────────────────────────────────────────────────

test("new flow: transactions-only primary requests products and no confirmation", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const req = captureLinkToken();

  const { flow, link_token } = await createLinkFlow({
    ownerUserId: owner,
    kind: "new",
    primaryProduct: "transactions",
    enabledFlags: defaultFlags(),
  });

  assert.equal(link_token, "link-sandbox-test");
  assert.equal(flow.kind, "new");
  assert.equal(flow.primaryProduct, "transactions");
  assert.equal(flow.itemId, null);

  const r = req();
  assert.deepEqual(r.products, [Products.Transactions]);
  assert.equal(r.additional_consented_products, undefined);
  assert.equal(r.confirm_cost, undefined);
  assert.equal(r.statements, undefined);
  assert.equal(r.access_token, undefined);
  assert.deepEqual(r.transactions, { days_requested: 90 });
});

test("new flow: primary investments with a co-consented core adds the core and never sends confirm_cost", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const req = captureLinkToken();

  const flags = defaultFlags();
  flags.transactions = false;
  flags.investments = true;
  flags.liabilities = true;

  const { flow } = await createLinkFlow({
    ownerUserId: owner,
    kind: "new",
    primaryProduct: "investments",
    enabledFlags: flags,
  });

  assert.equal(flow.primaryProduct, "investments");
  const r = req();
  assert.deepEqual(r.products, [Products.Investments]);
  assert.deepEqual(r.additional_consented_products, [Products.Liabilities]);
  assert.equal(r.confirm_cost, undefined);
  assert.equal(r.transactions, undefined);
});

test("new flow: statements primary carries the validated date range and never sends confirm_cost", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const req = captureLinkToken();

  const { flow } = await createLinkFlow({
    ownerUserId: owner,
    kind: "new",
    primaryProduct: "statements",
    enabledFlags: defaultFlags(),
    startDate: "2025-01-01",
    endDate: "2025-06-30",
  });

  assert.equal(flow.primaryProduct, "statements");
  const r = req();
  assert.deepEqual(r.statements, { start_date: "2025-01-01", end_date: "2025-06-30" });
  assert.equal(r.confirm_cost, undefined);
});

test("new flow: statements primary without a date range is invalid", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  captureLinkToken();

  await assert.rejects(
    createLinkFlow({
      ownerUserId: owner,
      kind: "new",
      primaryProduct: "statements",
      enabledFlags: defaultFlags(),
    }),
    (err: unknown) => err instanceof ProductLinkFlowError && err.code === "invalid_dates",
  );
});

test("new flow: an invalid primary product is rejected", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  captureLinkToken();

  await assert.rejects(
    createLinkFlow({
      ownerUserId: owner,
      kind: "new",
      primaryProduct: "balance" as never,
      enabledFlags: defaultFlags(),
    }),
    (err: unknown) => err instanceof ProductLinkFlowError && err.code === "invalid_primary",
  );
});

// ── createLinkFlow: reauth / account_selection / consent ──────────────────

test("reauth flow: update-mode token uses the item access token, no history window", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const itemId = makeItem(owner, { accessToken: "reauth-token" });
  const req = captureLinkToken();

  const { flow } = await createLinkFlow({ ownerUserId: owner, kind: "reauth", itemId });

  assert.equal(flow.kind, "reauth");
  assert.equal(flow.itemId, itemId);
  const r = req();
  assert.equal(r.access_token, "reauth-token");
  assert.equal(r.products, undefined);
  assert.equal(r.confirm_cost, undefined);
  assert.equal(r.transactions, undefined);
});

test("account_selection flow requests the account-selection update mode", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const itemId = makeItem(owner);
  const req = captureLinkToken();

  await createLinkFlow({ ownerUserId: owner, kind: "account_selection", itemId });

  const r = req();
  assert.equal(r.access_token, "access-token");
  assert.deepEqual(r.update, { account_selection_enabled: true });
});

test("consent flow for a standalone asset asks for the product and never sends confirm_cost", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const itemId = makeItem(owner);
  const req = captureLinkToken();

  await createLinkFlow({
    ownerUserId: owner,
    kind: "consent",
    itemId,
    consentProducts: ["assets"],
  });

  const r = req();
  assert.deepEqual(r.products, [Products.Assets]);
  assert.equal(r.additional_consented_products, undefined);
  assert.equal(r.confirm_cost, undefined);
  assert.equal(r.access_token, "access-token");
});

test("consent flow for an additional core uses additional_consented_products and never sends confirm_cost", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const itemId = makeItem(owner);
  const req = captureLinkToken();

  await createLinkFlow({
    ownerUserId: owner,
    kind: "consent",
    itemId,
    consentProducts: ["investments"],
  });

  const r = req();
  assert.equal(r.products, undefined);
  assert.deepEqual(r.additional_consented_products, [Products.Investments]);
  assert.equal(r.confirm_cost, undefined);
});

test("consent flow on a missing or cross-owner item is an item_not_found error", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  captureLinkToken();

  await assert.rejects(
    createLinkFlow({ ownerUserId: owner, kind: "consent", itemId: "nope" }),
    (err: unknown) => err instanceof ProductLinkFlowError && err.code === "item_not_found",
  );
});

// ── completeLinkFlow ───────────────────────────────────────────────────────

test("completeLinkFlow exchanges, upserts the item and accounts, and completes the flow", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const req = captureLinkToken();

  const { flow } = await createLinkFlow({
    ownerUserId: owner,
    kind: "new",
    primaryProduct: "transactions",
    enabledFlags: defaultFlags(),
  });
  req();

  const itemId = "exchanged-item";
  mockExchangeSuccess(itemId, "new-access-token", [
    {
      account_id: "acct-1",
      name: "Checking",
      official_name: "Primary Checking",
      mask: "0001",
      type: "depository",
      subtype: "checking",
      persistent_account_id: "persist-1",
    },
  ]);

  const { itemId: returnedItemId } = await completeLinkFlow({
    ownerUserId: owner,
    flowId: flow.id,
    publicToken: "public-token",
  });

  assert.equal(returnedItemId, itemId);
  const item = plaidItems.get(itemId);
  assert.ok(item, "item should be upserted");
  assert.equal(item.owner_user_id, owner);

  const acct = plaidAccounts.getByPlaidIdOwned("acct-1", owner);
  assert.ok(acct, "account should be upserted");
  assert.equal(acct.item_id, itemId);

  const policy = itemProductPolicies.get(itemId);
  assert.equal(policy.primaryProduct, "transactions");
  assert.equal(policy.enabled.transactions, true);

  assert.equal(productLinkFlows.getOwned(flow.id, owner)?.state, "completed");
});

test("completeLinkFlow rejects a cross-owner item conflict", async (t) => {
  t.after(() => mock.restoreAll());
  const ownerA = makeUser();
  const ownerB = makeUser();
  // The provider's item already belongs to another user.
  makeItem(ownerB, { id: "conflict-item" });
  const req = captureLinkToken();

  const { flow } = await createLinkFlow({
    ownerUserId: ownerA,
    kind: "new",
    primaryProduct: "transactions",
    enabledFlags: defaultFlags(),
  });
  req();

  mockExchangeSuccess("conflict-item", "new-access-token", []);

  await assert.rejects(
    completeLinkFlow({ ownerUserId: ownerA, flowId: flow.id, publicToken: "pub" }),
    (err: unknown) => err instanceof ProductLinkFlowError && err.code === "item_conflict",
  );
});

test("completeLinkFlow on an unknown flow is flow_not_found", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();

  await assert.rejects(
    completeLinkFlow({ ownerUserId: owner, flowId: "missing", publicToken: "pub" }),
    (err: unknown) => err instanceof ProductLinkFlowError && err.code === "flow_not_found",
  );
});

test("reauth complete: a provider health error is reauth_not_ready; the flow is failed and the item not reactivated", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const itemId = makeItem(owner);
  plaidItems.setStatus(itemId, "requires_relink");
  captureLinkToken();

  const { flow } = await createLinkFlow({ ownerUserId: owner, kind: "reauth", itemId });

  mock.method(plaid, "itemGet", async () => ({
    data: {
      item: {
        item_id: itemId,
        error: { error_code: "ITEM_LOGIN_REQUIRED", error_message: "re-login" },
      },
    },
  }));

  await assert.rejects(
    completeLinkFlow({ ownerUserId: owner, flowId: flow.id }),
    (err: unknown) => err instanceof ProductLinkFlowError && err.code === "reauth_not_ready",
  );

  assert.equal(
    plaidItems.get(itemId)?.status,
    "requires_relink",
    "a health-error reauth must not reactivate the item",
  );
  assert.notEqual(productLinkFlows.getOwned(flow.id, owner)?.state, "completed");
});

test("reauth complete: a provider item-id mismatch is reauth_not_ready and not completed", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const itemId = makeItem(owner);
  plaidItems.setStatus(itemId, "requires_relink");
  captureLinkToken();

  const { flow } = await createLinkFlow({ ownerUserId: owner, kind: "reauth", itemId });

  // Provider reports a DIFFERENT item for this token than the one we own.
  mock.method(plaid, "itemGet", async () => ({
    data: { item: { item_id: "different-item", error: null } },
  }));

  await assert.rejects(
    completeLinkFlow({ ownerUserId: owner, flowId: flow.id }),
    (err: unknown) => err instanceof ProductLinkFlowError && err.code === "reauth_not_ready",
  );

  assert.notEqual(productLinkFlows.getOwned(flow.id, owner)?.state, "completed");
});

test("reauth complete: a removed item is not reactivated and the flow is not completed", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const itemId = makeItem(owner);
  captureLinkToken();

  const { flow } = await createLinkFlow({ ownerUserId: owner, kind: "reauth", itemId });
  // Disconnect while the flow was pending.
  plaidItems.setStatus(itemId, "removed");

  await assert.rejects(
    completeLinkFlow({ ownerUserId: owner, flowId: flow.id }),
    (err: unknown) => err instanceof ProductLinkFlowError && err.code === "item_not_found",
  );

  assert.equal(
    plaidItems.get(itemId)?.status,
    "removed",
    "a removed item must not be reactivated by a reauth completion",
  );
  assert.notEqual(productLinkFlows.getOwned(flow.id, owner)?.state, "completed");
});

test("account_selection complete: a removed item does not rewrite accounts and the flow is not completed", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const itemId = makeItem(owner);
  captureLinkToken();

  plaidAccounts.upsert({
    itemId,
    plaidAccountId: "kept",
    name: "Keep",
    officialName: null,
    mask: null,
    type: "depository",
    subtype: "checking",
  });

  const { flow } = await createLinkFlow({
    ownerUserId: owner,
    kind: "account_selection",
    itemId,
  });
  // Disconnect while the flow was pending.
  plaidItems.setStatus(itemId, "removed");

  await assert.rejects(
    completeLinkFlow({ ownerUserId: owner, flowId: flow.id }),
    (err: unknown) => err instanceof ProductLinkFlowError && err.code === "item_not_found",
  );

  assert.equal(
    plaidItems.get(itemId)?.status,
    "removed",
    "a removed item must not be rewritten by an account_selection completion",
  );
  // No account write ran: the pre-existing row was not deselected/deleted.
  assert.ok(plaidAccounts.getByPlaidIdOwned("kept", owner), "accounts must not be rewritten");
  assert.notEqual(productLinkFlows.getOwned(flow.id, owner)?.state, "completed");
});

test("consent complete: a removed item is not completed and no reactivation happens", async (t) => {
  t.after(() => mock.restoreAll());
  const owner = makeUser();
  const itemId = makeItem(owner);
  captureLinkToken();

  const { flow } = await createLinkFlow({
    ownerUserId: owner,
    kind: "consent",
    itemId,
    consentProducts: ["assets"],
  });
  plaidItems.setStatus(itemId, "removed");

  await assert.rejects(
    completeLinkFlow({ ownerUserId: owner, flowId: flow.id }),
    (err: unknown) => err instanceof ProductLinkFlowError && err.code === "item_not_found",
  );

  assert.equal(plaidItems.get(itemId)?.status, "removed");
  assert.notEqual(productLinkFlows.getOwned(flow.id, owner)?.state, "completed");
});

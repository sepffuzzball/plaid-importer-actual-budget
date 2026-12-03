import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Same "env before config import" convention as the existing sync tests. The
// modules we import only carry *types* from ./client.js at runtime, but the
// config module reads these env vars at load time, so they are set first.
// No live Plaid call, no Actual API call, no cursor write: everything below is
// pure fixture-driven logic plus a recorded fake of the Actual API boundary.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-paypal-credit-lifecycle-test-"));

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

import {
  TransactionCode,
  TransactionPaymentChannelEnum,
  type Transaction as PlaidTxn,
} from "plaid";

const { bucketDelta } = await import("./lifecycle.js");
const { mapTransaction, importBatch } = await import("../actual/import.js");
import type { ActualTransaction } from "../actual/import.js";
import type { ActualApi } from "../actual/client.js";

const PLAID_ACCOUNT_ID = "plaid-paypal-credit";
const ACTUAL_ACCOUNT_ID = "acct-paypal-credit";
const SUB_ACCOUNT_ID = "plaid-paypal-credit-sub";

// A PayPal Credit (revolving credit line) account. The reporter's ledger shows
// four *posted* entries on the same account: two interest charges, a payment,
// and an adjustment. Plaid may render these with `merchant_name` null or absent
// and no `category`, so the bucket filter and the mapper must both tolerate that
// -- this file locks in the lifecycle (bucketDelta) half of that guarantee. The
// direct mapper/importBatch half lives in ../actual/import.paypal-credit.test.ts.
// SDK-compatible: every fixture satisfies Plaid's `Transaction` interface.
function makePlaidTxn(
  overrides: Pick<PlaidTxn, "transaction_id" | "amount" | "date" | "name"> &
    Partial<PlaidTxn>,
): PlaidTxn {
  return {
    account_id: PLAID_ACCOUNT_ID,
    amount: 0,
    iso_currency_code: "USD",
    unofficial_currency_code: null,
    date: "",
    location: {
      address: null,
      city: null,
      region: null,
      postal_code: null,
      country: null,
      lat: null,
      lon: null,
      store_number: null,
    },
    name: "",
    payment_meta: {
      reference_number: null,
      ppd_id: null,
      payee: null,
      by_order_of: null,
      payer: null,
      payment_method: null,
      payment_processor: null,
      reason: null,
    },
    pending: false,
    pending_transaction_id: null,
    account_owner: null,
    transaction_id: "",
    authorized_date: null,
    authorized_datetime: null,
    datetime: null,
    payment_channel: TransactionPaymentChannelEnum.Other,
    transaction_code: TransactionCode.Transfer,
    ...overrides,
  };
}

function paypalCreditFixtures(): PlaidTxn[] {
  return [
    // merchant_name deliberately absent (undefined) and no `category` field.
    makePlaidTxn({
      transaction_id: "ppc-interest-13136",
      amount: 131.36,
      date: "2026-11-24",
      name: "Interest",
      transaction_code: TransactionCode.Interest,
    }),
    // merchant_name explicitly null.
    makePlaidTxn({
      transaction_id: "ppc-interest-075",
      amount: 0.75,
      date: "2026-11-24",
      name: "Interest",
      merchant_name: null,
      transaction_code: TransactionCode.Interest,
    }),
    makePlaidTxn({
      transaction_id: "ppc-payment-202",
      amount: -202,
      date: "2026-11-17",
      name: "Payment",
      merchant_name: null,
    }),
    makePlaidTxn({
      transaction_id: "ppc-adjustment-15",
      amount: -15,
      date: "2026-11-11",
      name: "Adjustment",
      merchant_name: null,
      transaction_code: TransactionCode.Adjustment,
    }),
  ];
}

// Plaid sign convention -> Actual cents, via the mapper inversion
// (`Math.round(plaidTxn.amount * 100) * -1`). Interest and adjustment are
// charges (Plaid positive), so the sign flip makes them negative in Actual; the
// payment is a credit (Plaid negative), so it becomes positive.
const expectedAmountCents: Record<string, number> = {
  "ppc-interest-13136": 13136 * -1, // -13136
  "ppc-interest-075": 0.75 * 100 * -1, // -75
  "ppc-payment-202": -202 * 100 * -1, // 20200
  "ppc-adjustment-15": -15 * 100 * -1, // 1500
};

type ImportsCall = { accountId: string; transactions: ActualTransaction[] };

// A stand-in for the Actual API that only records `importTransactions` calls.
// No live Actual client is used.
function recordedActualApi(): { api: ActualApi; calls: ImportsCall[] } {
  const calls: ImportsCall[] = [];
  const api = {
    importTransactions: async (accountId: string, transactions: ActualTransaction[]) => {
      calls.push({ accountId, transactions });
      return { errors: [], added: [], updated: [] };
    },
  } as unknown as ActualApi;
  return { api, calls };
}

test("bucketDelta: posted PayPal Credit rows all bucket as ordinary imports (pending_visible=0) and importBatch keeps all four cent values", async () => {
  const fixtures = paypalCreditFixtures();
  assert.equal(fixtures.length, 4);

  const result = bucketDelta({
    delta: { added: fixtures, modified: [], removed: [] },
    targetByPlaidAcct: new Map([
      [PLAID_ACCOUNT_ID, { mapping: { pending_visible: 0, actual_account_id: ACTUAL_ACCOUNT_ID } }],
    ]),
    plaidItemId: "item-ppc",
  });

  // The user's default pending toggle is off (pending_visible=0). These rows are
  // all posted (pending=false), so they must pass regardless of that toggle.
  const imports = result.importsByPlaidAccount.get(PLAID_ACCOUNT_ID);
  assert.ok(imports, "a bucket must exist for the mapped Plaid account");
  assert.equal(imports.length, 4, "all four posted rows must be retained as ordinary imports");

  const ids = imports.map((t) => t.transaction_id);
  assert.equal(new Set(ids).size, 4, "source ids stay distinct");
  assert.deepEqual(
    [...new Set(ids)].sort(),
    Object.keys(expectedAmountCents).sort(),
    "imported source ids are unchanged (no reassignment)",
  );

  // None are pending-with-a-pair or removals: no promotion/removal side effects.
  assert.equal(result.promotionsByActualAccount.size, 0);
  assert.equal(result.removalsByActualAccount.size, 0);

  // Feed the bucketed transactions through the real importBatch into a recorded
  // Actual payload; all four must survive with exact sign-inverted cents.
  const { api, calls } = recordedActualApi();
  const outcome = await importBatch(api, ACTUAL_ACCOUNT_ID, imports);
  assert.deepEqual(outcome, { errors: [], added: [], updated: [] });
  assert.equal(calls.length, 1, "importTransactions must be called exactly once");
  assert.equal(calls[0]!.accountId, ACTUAL_ACCOUNT_ID);

  const payload = calls[0]!.transactions;
  assert.equal(payload.length, 4, "all four posted rows reach the Actual payload");

  const centsByType = Object.fromEntries(
    payload.map((t) => [t.imported_id, t.amount]),
  ) as Record<string, number>;
  assert.deepEqual(centsByType, expectedAmountCents);

  const fixtureNameById = new Map(fixtures.map((t) => [t.transaction_id, t.name]));
  for (const t of payload) {
    assert.equal(t.cleared, true, "posted rows are marked cleared");
    // merchant_name null/absent -> payee must fall back to `name`, never
    // "Unknown"/"MissingProvider".
    assert.equal(t.imported_payee, t.payee_name);
    assert.equal(t.imported_payee, fixtureNameById.get(t.imported_id), "payee falls back to the source name");
    assert.ok(!["Unknown", "MissingProvider"].includes(t.imported_payee));
  }
});

test("bucketDelta: pending interest 0.75 is excluded only when pending_visible is off; retained when on; posted interest retained in both", () => {
  const posted = makePlaidTxn({
    transaction_id: "ppc-interest-075-posted",
    amount: 0.75,
    date: "2026-11-24",
    name: "Interest",
    merchant_name: null,
    transaction_code: TransactionCode.Interest,
    pending: false,
  });
  const pending = makePlaidTxn({
    transaction_id: "ppc-interest-075-pending",
    amount: 0.75,
    date: "2026-11-24",
    name: "Interest",
    merchant_name: null,
    transaction_code: TransactionCode.Interest,
    pending: true,
  });

  const run = (pendingVisible: number) =>
    bucketDelta({
      delta: { added: [posted, pending], modified: [], removed: [] },
      targetByPlaidAcct: new Map([
        [PLAID_ACCOUNT_ID, { mapping: { pending_visible: pendingVisible, actual_account_id: ACTUAL_ACCOUNT_ID } }],
      ]),
      plaidItemId: "item-ppc",
    });

  const off = run(0);
  const on = run(1);

  const offIds = (off.importsByPlaidAccount.get(PLAID_ACCOUNT_ID) ?? []).map((t) => t.transaction_id);
  const onIds = (on.importsByPlaidAccount.get(PLAID_ACCOUNT_ID) ?? []).map((t) => t.transaction_id);

  // Posted interest is retained regardless of the pending toggle.
  assert.ok(offIds.includes("ppc-interest-075-posted"), "posted interest must be retained with pending_visible=0");
  assert.ok(onIds.includes("ppc-interest-075-posted"), "posted interest must be retained with pending_visible=1");

  // The pending twin is excluded ONLY while the toggle is off.
  assert.equal(offIds.length, 1, "pending interest must be excluded when pending_visible=0");
  assert.ok(!offIds.includes("ppc-interest-075-pending"));
  assert.equal(onIds.length, 2, "pending interest must be retained when pending_visible=1");
  assert.ok(onIds.includes("ppc-interest-075-pending"));

  // The pending row never routes into promotions (no pairing): it stays an
  // ordinary import candidate either way.
  assert.equal(off.promotionsByActualAccount.size, 0);
  assert.equal(on.promotionsByActualAccount.size, 0);
});

test("bucketDelta: unmapped subaccount row is dropped (no other-account routing) and never labeled a missing provider", () => {
  const fixtures = paypalCreditFixtures();
  const sub = makePlaidTxn({
    account_id: SUB_ACCOUNT_ID,
    transaction_id: "ppc-sub-missingprovider",
    amount: 5,
    date: "2026-11-24",
    name: "Interest",
    merchant_name: "MissingProvider",
  });

  const result = bucketDelta({
    delta: { added: [...fixtures, sub], modified: [], removed: [] },
    targetByPlaidAcct: new Map([
      [PLAID_ACCOUNT_ID, { mapping: { pending_visible: 0, actual_account_id: ACTUAL_ACCOUNT_ID } }],
    ]),
    plaidItemId: "item-ppc",
  });

  // The unmapped subaccount id is not in the target map: it must not create its
  // own bucket and must not be routed into the mapped account.
  assert.equal(result.importsByPlaidAccount.has(SUB_ACCOUNT_ID), false);
  const imports = result.importsByPlaidAccount.get(PLAID_ACCOUNT_ID)!;
  assert.equal(imports.length, 4, "only the mapped account's four rows are imported");
  assert.ok(
    imports.every((t) => t.account_id === PLAID_ACCOUNT_ID),
    "unmapped subaccount row must not leak into the mapped account",
  );
  assert.equal(result.promotionsByActualAccount.size, 0);
  assert.equal(result.removalsByActualAccount.size, 0);

  // Nothing is categorized as a missing provider: the mapped rows fall back to
  // `name`, never "MissingProvider"/"Unknown" (the sub row is dropped, so it
  // never even produces a payee placeholder).
  for (const t of imports) {
    const mapped = mapTransaction(t, ACTUAL_ACCOUNT_ID);
    assert.equal(mapped.imported_payee, t.name);
    assert.notEqual(mapped.imported_payee, "MissingProvider");
    assert.notEqual(mapped.imported_payee, "Unknown");
  }
});

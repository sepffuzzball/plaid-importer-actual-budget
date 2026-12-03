import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The mapper/importBatch only carry *types* from ./client.js, so nothing here is
// imported at runtime. These env vars are still set before the dynamic import
// below so the file follows the same "env before config import" convention the
// other tests in this directory use.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plaid-importer-paypal-credit-test-"));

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

const { mapTransaction, importBatch } = await import("./import.js");
import type { ActualTransaction } from "./import.js";
import type { ActualApi } from "./client.js";

const ACTUAL_ACCOUNT_ID = "acct-paypal-credit";

// A PayPal Credit (revolving credit line) account. The user's screenshot shows
// four *posted* entries on the same account: two interest charges, a payment,
// and an adjustment. Plaid may render these with `merchant_name` null or absent
// and no `category`, so the mapper must tolerate both — that is exactly what we
// are locking in below. SDK-compatible: every fixture satisfies Plaid's
// `Transaction` interface.
function makePlaidTxn(
  overrides: Pick<PlaidTxn, "transaction_id" | "amount" | "date" | "name"> &
    Partial<PlaidTxn>,
): PlaidTxn {
  return {
    account_id: ACTUAL_ACCOUNT_ID,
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
    // merchant_name deliberately absent (undefined) and no `category` field:
    // the mapper must fall back to `name`.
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

type ImportsCall = { accountId: string; transactions: ActualTransaction[] };

// A stand-in for the Actual API that only records `importTransactions` calls.
// No live Actual or Plaid client is used, and nothing is invented from the
// Liabilities endpoint: the fixtures are plain Plaid Transactions.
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

// Plaid sign convention -> Actual cents, via the current mapper inversion
// (`Math.round(plaidTxn.amount * 100) * -1`). Interest and adjustment are
// charges (Plaid positive), so the sign flip makes them negative in Actual.
// The payment is a credit (Plaid negative), so it becomes positive.
const expectedAmountCents: Record<string, number> = {
  "ppc-interest-13136": 13136 * -1, // -13136
  "ppc-interest-075": 0.75 * 100 * -1, // -75
  "ppc-payment-202": -202 * 100 * -1, // 20200
  "ppc-adjustment-15": -15 * 100 * -1, // 1500
};

test("mapTransaction: preserves PayPal Credit interest/adjustment rows (posting, sign inversion, merchant/category optional)", () => {
  const fixtures = paypalCreditFixtures();
  assert.equal(fixtures.length, 4);

  const expectedDates: Record<string, string> = {
    "ppc-interest-13136": "2026-11-24",
    "ppc-interest-075": "2026-11-24",
    "ppc-payment-202": "2026-11-17",
    "ppc-adjustment-15": "2026-11-11",
  };

  for (const txn of fixtures) {
    const mapped = mapTransaction(txn, ACTUAL_ACCOUNT_ID);

    assert.equal(mapped.account, ACTUAL_ACCOUNT_ID);
    assert.equal(mapped.date, expectedDates[txn.transaction_id]);
    assert.equal(mapped.amount, expectedAmountCents[txn.transaction_id]);
    assert.equal(mapped.imported_id, txn.transaction_id);
    // Posted rows: `pending` is false, so Actual rows are cleared.
    assert.equal(mapped.cleared, true);
    // No merchant_name and no category is required. The mapper must fall back
    // to `name`, never "Unknown" and never touch `category`.
    assert.equal(mapped.payee_name, txn.name);
    assert.equal(mapped.imported_payee, txn.name);
    // Same-account: every row carries the same Actual account.
    assert.equal(mapped.account, ACTUAL_ACCOUNT_ID);
  }
});

test("importBatch: retains all four rows with distinct imported_id (no dedup of same payee/date interest)", async () => {
  const fixtures = paypalCreditFixtures();
  const { api, calls } = recordedActualApi();

  const outcome = await importBatch(api, ACTUAL_ACCOUNT_ID, fixtures);

  assert.deepEqual(outcome, { errors: [], added: [], updated: [] });
  assert.equal(calls.length, 1, "importTransactions must be called exactly once");
  assert.equal(calls[0]!.accountId, ACTUAL_ACCOUNT_ID);

  const payload = calls[0]!.transactions;
  assert.equal(payload.length, 4, "all four PayPal Credit entries must be retained");

  const ids = payload.map((t) => t.imported_id);
  assert.equal(new Set(ids).size, 4, "every row keeps a distinct source transaction_id");

  // The two interest rows share payee "Interest" and date 2026-11-24; they must
  // not be collapsed — Actual dedups on imported_id, so both stay.
  const interestRows = payload.filter((t) => t.imported_payee === "Interest");
  assert.equal(interestRows.length, 2, "same payee/date interest rows are not deduped");
  assert.equal(new Set(interestRows.map((t) => t.imported_id)).size, 2);

  for (const txn of payload) {
    assert.equal(txn.amount, expectedAmountCents[txn.imported_id]);
    assert.equal(txn.cleared, true);
  }

  // Exact sign-inverted cents, covering interest, payment, and adjustment.
  const centsByType = Object.fromEntries(
    payload.map((t) => [t.imported_id, t.amount]),
  ) as Record<string, number>;
  assert.deepEqual(centsByType, {
    "ppc-interest-13136": -13136,
    "ppc-interest-075": -75,
    "ppc-payment-202": 20200,
    "ppc-adjustment-15": 1500,
  });
});

test("importBatch: rerun produces stable imported_id payload for Actual dedup", async () => {
  const fixtures = paypalCreditFixtures();
  const { api, calls } = recordedActualApi();

  await importBatch(api, ACTUAL_ACCOUNT_ID, fixtures);
  const firstPayload = calls[0]!.transactions;
  const firstImportedIds = firstPayload.map((t) => t.imported_id);

  // Rerun the same batch (e.g. an item re-sync that yields the same txns).
  await importBatch(api, ACTUAL_ACCOUNT_ID, fixtures);
  const secondPayload = calls[1]!.transactions;
  const secondImportedIds = secondPayload.map((t) => t.imported_id);

  assert.deepEqual(
    secondImportedIds,
    firstImportedIds,
    "rerun must yield stable imported_id values so Actual can dedup by source id",
  );
  assert.deepEqual(
    secondPayload,
    firstPayload,
    "rerun must produce an identical payload for the same Plaid rows",
  );
});

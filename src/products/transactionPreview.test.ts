import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";

// These modules import the config singleton (which validates env), so set the
// minimum env before pulling them in.
process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");

const {
  previewTransactions,
  validateTransactionPreviewDates,
  TRANSACTION_PAGE_COUNT,
  TRANSACTION_MAX_PAGES,
  TRANSACTION_MAX_BYTES,
  TRANSACTION_MAX_MS,
  TRANSACTION_MAX_RECORDS,
} = await import("./transactionPreview.js");
const { PlaidAdapterError, AXIOS_TIMEOUT_MS } = await import("./plaidApi.js");
type PlaidClient = import("./plaidApi.js").PlaidClient;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
type Obj = Record<string, unknown>;

function assertOnlyKeys(obj: Obj, keys: readonly string[], label?: string): void {
  const actual = Object.keys(obj).sort();
  const expected = [...keys].sort();
  assert.deepEqual(actual, expected, label ?? "unexpected keys on object");
}

/** A fake PlaidClient exposing only the methods used by the adapter. */
function fakeClient(methods: Obj): PlaidClient {
  return methods as unknown as PlaidClient;
}

function txn(overrides: Obj): Obj {
  return {
    transaction_id: "txn-1",
    account_id: "acct-credit",
    date: "2024-01-15",
    authorized_date: "2024-01-14",
    name: "Interest",
    merchant_name: null,
    amount: 131.36,
    iso_currency_code: "USD",
    unofficial_currency_code: null,
    pending: false,
    ...overrides,
  };
}

function creditAccount(overrides: Obj = {}): Obj {
  return {
    account_id: "acct-credit",
    name: "PayPal Credit",
    mask: "1234",
    type: "credit",
    subtype: "credit card",
    balances: {
      current: 200,
      available: 1200,
      limit: 2500,
      iso_currency_code: "USD",
      unofficial_currency_code: null,
    },
    ...overrides,
  };
}

function pageResponse(opts: {
  total: number;
  txns: Obj[];
  requestId?: string;
  accounts?: Obj[];
  item?: Obj;
}): { data: Obj } {
  return {
    data: {
      item: opts.item ?? { item_id: "item-1" },
      accounts: opts.accounts ?? [],
      transactions: opts.txns,
      total_transactions: opts.total,
      request_id: opts.requestId ?? "req-1",
    },
  };
}

/** Four PayPal credit rows that mirror the missing-interest diagnostic. */
function paypalFixture(): Obj[] {
  return [
    txn({ transaction_id: "txn-interest", name: "Interest", amount: 131.36 }),
    txn({ transaction_id: "txn-pmt-075", name: "Payment", amount: 0.75 }),
    txn({ transaction_id: "txn-pmt-202", name: "Payment", amount: -202 }),
    txn({ transaction_id: "txn-adjust", name: "Adjustment", amount: -15 }),
  ];
}

// ---------------------------------------------------------------------------
// Artifact preservation: every provider row survives, with Actual amounts.
// ---------------------------------------------------------------------------
test("previewTransactions: preserves all four provider rows with the exact Actual sign/rounding", async (t) => {
  t.after(() => mock.restoreAll());

  const rows = paypalFixture();
  let captured: Obj | undefined;
  let capturedOpts: Obj | undefined;
  const client = fakeClient({
    transactionsGet: async (req: unknown, opts?: { signal?: AbortSignal }) => {
      captured = req as Obj;
      capturedOpts = opts as unknown as Obj;
      return pageResponse({
        total: rows.length,
        txns: rows,
        requestId: "req-preview",
        accounts: [creditAccount()],
      });
    },
  });

  const res = await previewTransactions(
    "access-test",
    { startDate: "2024-01-01", endDate: "2024-12-31" },
    { client },
  );

  // Request shape: /transactions/get with count/offset, never /sync.
  assert.deepEqual(captured?.access_token, "access-test");
  assert.deepEqual(captured?.start_date, "2024-01-01");
  assert.deepEqual(captured?.end_date, "2024-12-31");
  assert.deepEqual(captured?.options, {
    count: TRANSACTION_PAGE_COUNT,
    offset: 0,
  });

  // Transport options: the response is read as raw text (byte accounting before
  // JSON parse), the byte cap is applied to the REMAINING budget, and the
  // in-flight request is tied to the deadline's AbortSignal.
  assert.equal(capturedOpts?.responseType, "text");
  assert.deepEqual(capturedOpts?.transformResponse, []);
  assert.equal(capturedOpts?.maxContentLength, TRANSACTION_MAX_BYTES);
  assert.equal(typeof capturedOpts?.signal, "object");
  assert.equal(capturedOpts?.signal instanceof AbortSignal, true);

  assert.equal(res.requestId, "req-preview");
  assert.equal(res.data.totalTransactions, rows.length);
  assert.equal(res.data.transactions.length, 4);
  assert.equal(res.data.source, "plaid_transactions_get");
  assert.equal(res.data.notice, "same_transactions_source_no_missing_row_guarantee");

  // No dedup / no filter: all four rows present, in order, ids unique.
  const ids = res.data.transactions.map((x) => x.transaction_id);
  assert.deepEqual(ids, ["txn-interest", "txn-pmt-075", "txn-pmt-202", "txn-adjust"]);
  assert.equal(new Set(ids).size, 4);

  // Exact Actual mapper sign/rounding (-Math.round(amount*100)).
  const amounts = res.data.transactions.map((x) => x.actualAmountCents);
  assert.deepEqual(amounts, [-13136, -75, 20200, 1500]);

  // Verbatim fields preserved (no relabeling / reclassification).
  assert.deepEqual(res.data.transactions.map((x) => x.name), [
    "Interest",
    "Payment",
    "Payment",
    "Adjustment",
  ]);
  assert.deepEqual(res.data.transactions.map((x) => x.merchant_name), [null, null, null, null]);
  assert.deepEqual(res.data.transactions.map((x) => x.pending), [false, false, false, false]);

  assert.equal(res.data.accounts.length, 1);
  assertOnlyKeys(res.data.accounts[0]! as unknown as Obj, [
    "account_id",
    "name",
    "mask",
    "type",
    "subtype",
    "balances",
  ]);
});

test("previewTransactions: keeps BOTH pending and posted rows (no pending_visible filter)", async (t) => {
  t.after(() => mock.restoreAll());

  const client = fakeClient({
    transactionsGet: async () =>
      pageResponse({
        total: 2,
        txns: [
          txn({ transaction_id: "txn-pending", name: "Pending Charge", pending: true }),
          txn({ transaction_id: "txn-posted", name: "Posted Charge", pending: false }),
        ],
        requestId: "req-pending",
        accounts: [creditAccount()],
      }),
  });

  const res = await previewTransactions(
    "access-test",
    { startDate: "2024-01-01", endDate: "2024-12-31" },
    { client },
  );

  // A preview is a raw provider view: it must not drop or merge the pending row
  // based on any mapping-level visibility flag.
  assert.equal(res.data.transactions.length, 2);
  assert.deepEqual(
    res.data.transactions.map((x) => [x.transaction_id, x.pending]),
    [
      ["txn-pending", true],
      ["txn-posted", false],
    ],
  );
});

// ---------------------------------------------------------------------------
// Malicious / nested secret fields are stripped from accounts and transactions.
// ---------------------------------------------------------------------------
test("previewTransactions: strips access_token/config/headers and nested sentinels", async (t) => {
  t.after(() => mock.restoreAll());

  const scoped = txn({
    transaction_id: "txn-scoped",
    access_token: "at-sentinel",
    secret: "secret1",
    category: ["Shops"],
    category_id: "10000000",
    location: { city: "X" },
    payment_meta: { by_order_of: "x" },
  });
  const account = creditAccount({
    access_token: "at-account",
    numbers: { ach: { account: "010101", routing: "111000025" } },
    item: { item_id: "item-1" },
    config: { headers: { "PLAID-SECRET": "secret1" } },
    official_name: "Everyday",
    verification_status: "automatically_verified",
    persistent_account_id: "persist-1",
  });

  const client = fakeClient({
    transactionsGet: async () =>
      pageResponse({ total: 1, txns: [scoped], accounts: [account], requestId: "req-scoped" }),
  });

  const res = await previewTransactions(
    "access-test",
    { startDate: "2024-01-01", endDate: "2024-12-31" },
    { client },
  );

  const txnOut = res.data.transactions[0]!;
  assertOnlyKeys(txnOut as unknown as Obj, [
    "transaction_id",
    "account_id",
    "date",
    "authorized_date",
    "name",
    "merchant_name",
    "amount",
    "iso_currency_code",
    "unofficial_currency_code",
    "pending",
    "actualAmountCents",
  ]);
  assert.ok(!("access_token" in txnOut));
  assert.ok(!("category" in txnOut));
  assert.ok(!("location" in txnOut));
  assert.ok(!("payment_meta" in txnOut));

  const acctOut = res.data.accounts[0]!;
  assertOnlyKeys(acctOut as unknown as Obj, ["account_id", "name", "mask", "type", "subtype", "balances"]);
  assert.ok(!("access_token" in acctOut));
  assert.ok(!("numbers" in acctOut));
  assert.ok(!("item" in acctOut));
  assert.ok(!("config" in acctOut));
  assert.ok(!("official_name" in acctOut));
  assert.ok(!("verification_status" in acctOut));
  assert.ok(!("persistent_account_id" in acctOut));
});

// ---------------------------------------------------------------------------
// Pagination respects provider total_transactions; beforeRequest runs per page.
// ---------------------------------------------------------------------------
test("previewTransactions: paginates with offset, calls beforeRequest before each page", async (t) => {
  t.after(() => mock.restoreAll());

  const offsets: number[] = [];
  const beforeCalls: number[] = [];
  let call = 0;
  const client = fakeClient({
    transactionsGet: async (req: { options?: { offset?: number } }) => {
      call += 1;
      const offset = req.options?.offset ?? 0;
      offsets.push(offset);
      const start = (call - 1) * TRANSACTION_PAGE_COUNT;
      const txns = Array.from({ length: TRANSACTION_PAGE_COUNT }, (_, i) =>
        txn({ transaction_id: `txn-${start + i}`, name: `row-${start + i}` }),
      );
      if (call === 1) {
        return pageResponse({ total: 500, txns, requestId: "req-p1", accounts: [creditAccount()] });
      }
      return pageResponse({ total: 500, txns, requestId: "req-p2" });
    },
  });

  const res = await previewTransactions(
    "access-test",
    {
      startDate: "2024-01-01",
      endDate: "2024-12-31",
      beforeRequest: async () => {
        beforeCalls.push(call);
      },
    },
    { client },
  );

  assert.deepEqual(offsets, [0, TRANSACTION_PAGE_COUNT]);
  assert.deepEqual(beforeCalls, [0, 1]);
  assert.equal(res.data.transactions.length, 500);
  assert.equal(res.data.transactions[0]!.transaction_id, "txn-0");
  assert.equal(res.data.transactions[499]!.transaction_id, "txn-499");
  assert.equal(res.requestId, "req-p2");
  assert.equal(res.data.totalTransactions, 500);
  assert.equal(res.data.accounts.length, 1);
});

test("previewTransactions: supports a synchronous beforeRequest in the loop", async (t) => {
  t.after(() => mock.restoreAll());

  let calls = 0;
  const client = fakeClient({
    transactionsGet: async () => {
      calls += 1;
      const txns = Array.from({ length: TRANSACTION_PAGE_COUNT }, (_, i) =>
        txn({ transaction_id: `txn-${calls}-${i}` }),
      );
      return pageResponse({ total: 500, txns, requestId: `req-${calls}` });
    },
  });

  let beforeCount = 0;
  await previewTransactions(
    "access-test",
    {
      startDate: "2024-01-01",
      endDate: "2024-12-31",
      beforeRequest: () => {
        beforeCount += 1;
      },
    },
    { client },
  );

  assert.equal(beforeCount, 2);
});

// ---------------------------------------------------------------------------
// No-progress pagination throws the fixed safe error (never silent).
// ---------------------------------------------------------------------------
test("previewTransactions: no-progress pagination throws product_no_progress", async (t) => {
  t.after(() => mock.restoreAll());

  let call = 0;
  const client = fakeClient({
    transactionsGet: async () => {
      call += 1;
      if (call === 1) {
        return pageResponse({
          total: 300,
          txns: Array.from({ length: TRANSACTION_PAGE_COUNT }, (_, i) =>
            txn({ transaction_id: `txn-${i}` }),
          ),
        });
      }
      return pageResponse({ total: 300, txns: [] });
    },
  });

  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_no_progress",
  );
});

// ---------------------------------------------------------------------------
// Bounds: page cap, record cap, cumulative byte cap, deadline.
// ---------------------------------------------------------------------------
test("previewTransactions: throws product_limit_exceeded on the page cap", async (t) => {
  t.after(() => mock.restoreAll());

  let call = 0;
  const client = fakeClient({
    transactionsGet: async () => {
      call += 1;
      // SHORT pages: each returns far fewer than requested (100 < 250). The total
      // is within the record cap, so the page cap is what gets hit - not the
      // record-cap reject above.
      const txns = Array.from({ length: 100 }, (_, i) =>
        txn({ transaction_id: `txn-${call}-${i}` }),
      );
      return pageResponse({ total: TRANSACTION_MAX_RECORDS, txns, requestId: `req-${call}` });
    },
  });

  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
  assert.equal(call, TRANSACTION_MAX_PAGES);
});

test("previewTransactions: throws product_limit_exceeded on the record cap", async (t) => {
  t.after(() => mock.restoreAll());

  // A total above the record cap is rejected up front without fetching pages.
  const txns = Array.from({ length: TRANSACTION_MAX_RECORDS + 10 }, (_, i) =>
    txn({ transaction_id: `txn-${i}` }),
  );
  const client = fakeClient({
    transactionsGet: async () =>
      pageResponse({ total: txns.length, txns, requestId: "req-rec" }),
  });

  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
});

test("previewTransactions: throws product_limit_exceeded on the cumulative byte cap", async (t) => {
  t.after(() => mock.restoreAll());

  const bigName = "x".repeat(TRANSACTION_MAX_BYTES + 1024);
  const client = fakeClient({
    transactionsGet: async () =>
      pageResponse({ total: 250, txns: [txn({ name: bigName })], requestId: "req-bytes" }),
  });

  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
});

test("previewTransactions: throws product_limit_exceeded when the deadline elapses", async (t) => {
  t.after(() => mock.restoreAll());

  // The deadline is monotonic (performance.now), not wall-clock Date.now.
  let now = 1_000;
  mock.method(performance, "now", () => now);

  let call = 0;
  const client = fakeClient({
    transactionsGet: async () => {
      call += 1;
      if (call === 1) now += TRANSACTION_MAX_MS + 1;
      return pageResponse({
        total: 500,
        txns: Array.from({ length: TRANSACTION_PAGE_COUNT }, (_, i) =>
          txn({ transaction_id: `txn-${i}` }),
        ),
        requestId: `req-${call}`,
      });
    },
  });

  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
  assert.equal(call, 1);
});

test("previewTransactions: advances offset by the ACTUAL returned rows, not the requested count", async (t) => {
  t.after(() => mock.restoreAll());

  const offsets: number[] = [];
  let call = 0;
  const client = fakeClient({
    transactionsGet: async (req: { options?: { offset?: number } }) => {
      call += 1;
      const offset = req.options?.offset ?? 0;
      offsets.push(offset);
      // A SHORT page: only 100 rows come back even though 250 were requested.
      const count = 100;
      const txns = Array.from({ length: count }, (_, i) =>
        txn({ transaction_id: `txn-${(call - 1) * count + i}` }),
      );
      return pageResponse({ total: 200, txns, requestId: `req-${call}` });
    },
  });

  const res = await previewTransactions(
    "access-test",
    { startDate: "2024-01-01", endDate: "2024-12-31" },
    { client },
  );

  // The second page must start at 100 (the actual rows returned), not 250.
  assert.deepEqual(offsets, [0, 100]);
  assert.equal(res.data.transactions.length, 200);
  assert.equal(res.data.transactions[99]!.transaction_id, "txn-99");
  assert.equal(res.data.transactions[100]!.transaction_id, "txn-100");
});

test("previewTransactions: handles an oversized returned page (more rows than requested)", async (t) => {
  t.after(() => mock.restoreAll());

  const offsets: number[] = [];
  let call = 0;
  const client = fakeClient({
    transactionsGet: async (req: { options?: { offset?: number } }) => {
      call += 1;
      offsets.push(req.options?.offset ?? 0);
      // More rows than requested in a single response.
      const count = TRANSACTION_PAGE_COUNT + 50;
      const txns = Array.from({ length: count }, (_, i) =>
        txn({ transaction_id: `txn-${i}` }),
      );
      return pageResponse({ total: count, txns, requestId: `req-${call}` });
    },
  });

  const res = await previewTransactions(
    "access-test",
    { startDate: "2024-01-01", endDate: "2024-12-31" },
    { client },
  );

  // Offset must not jump by the requested count; it respects the actual rows.
  assert.deepEqual(offsets, [0]);
  assert.equal(res.data.transactions.length, TRANSACTION_PAGE_COUNT + 50);
  assert.equal(res.data.totalTransactions, TRANSACTION_PAGE_COUNT + 50);
});

test("previewTransactions: throws product_limit_exceeded on the COMBINED byte cap across pages", async (t) => {
  t.after(() => mock.restoreAll());

  // Each page is under the 10 MiB cap alone, but together they exceed it.
  const perPage = Math.floor(TRANSACTION_MAX_BYTES * 0.6);
  const maxContentLengths: number[] = [];
  let call = 0;
  const client = fakeClient({
    transactionsGet: async (_req: unknown, opts?: { maxContentLength?: number }) => {
      call += 1;
      maxContentLengths.push(opts?.maxContentLength ?? -1);
      const txns = [txn({ transaction_id: `txn-${call}`, name: "y".repeat(perPage) })];
      return pageResponse({ total: 5_000, txns, requestId: `req-${call}` });
    },
  });

  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );

  // Page 1 gets the full budget; page 2 gets only the REMAINING budget.
  assert.equal(call, 2);
  assert.equal(maxContentLengths[0], TRANSACTION_MAX_BYTES);
  assert.ok(maxContentLengths[1]! < TRANSACTION_MAX_BYTES, "page 2 cap must be the remaining budget");
});

test("previewTransactions: the deadline bounds a slow beforeRequest hook", async (t) => {
  t.after(() => mock.restoreAll());

  let now = 1_000;
  mock.method(performance, "now", () => now);

  let call = 0;
  const client = fakeClient({
    transactionsGet: async () => {
      call += 1;
      return pageResponse({ total: 1, txns: [txn({ transaction_id: "txn-1" })], requestId: "req-1" });
    },
  });

  // The hook alone pushes past the deadline; the provider call must NOT be
  // dispatched at all.
  await assert.rejects(
    previewTransactions(
      "access-test",
      {
        startDate: "2024-01-01",
        endDate: "2024-12-31",
        beforeRequest: async () => {
          now += TRANSACTION_MAX_MS + 1;
        },
      },
      { client },
    ),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
  assert.equal(call, 0);
});

test("previewTransactions: a response that completes after the deadline elapses still throws", async (t) => {
  t.after(() => mock.restoreAll());

  let now = 1_000;
  mock.method(performance, "now", () => now);

  let call = 0;
  const client = fakeClient({
    transactionsGet: async () => {
      call += 1;
      // The provider is slow: it only "returns" after the deadline has passed.
      now += TRANSACTION_MAX_MS + 1;
      return pageResponse({ total: 1, txns: [txn({ transaction_id: "txn-1" })], requestId: "req-1" });
    },
  });

  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
  assert.equal(call, 1);
});

test("previewTransactions: aborts an in-flight request when the deadline timer fires", async (t) => {
  t.after(() => mock.restoreAll());

  t.mock.timers.enable({ apis: ["setTimeout"] });

  let capturedSignal: AbortSignal | undefined;
  let resolveReq!: () => void;
  const gate = new Promise<void>((resolve) => {
    resolveReq = resolve;
  });
  const client = fakeClient({
    transactionsGet: async (_req: unknown, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal;
      return gate as never;
    },
  });

  const pending = previewTransactions(
    "access-test",
    { startDate: "2024-01-01", endDate: "2024-12-31" },
    { client },
  );

  // Let the request actually go in flight (the op runs in a microtask), so the
  // signal is captured BEFORE the timer fires. Without this flush the timer
  // would fire first and the provider call would never be dispatched.
  await Promise.resolve();

  // Fire the deadline timer while the request is still in flight.
  t.mock.timers.tick(TRANSACTION_MAX_MS + 1);

  await assert.rejects(
    pending,
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
  assert.equal(capturedSignal?.aborted, true);
  resolveReq();
});

// ---------------------------------------------------------------------------
// Pagination consistency / account merge / hook deadline bound.
// ---------------------------------------------------------------------------
test("previewTransactions: product_invalid_response when total_transactions changes between pages", async (t) => {
  t.after(() => mock.restoreAll());

  let call = 0;
  const client = fakeClient({
    transactionsGet: async () => {
      call += 1;
      const total = call === 1 ? 500 : 300;
      const txns = Array.from({ length: TRANSACTION_PAGE_COUNT }, (_, i) =>
        txn({ transaction_id: `txn-${call}-${i}` }),
      );
      return pageResponse({ total, txns, requestId: `req-${call}` });
    },
  });

  // It must not silently re-target the goal and succeed.
  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_invalid_response",
  );
  assert.equal(call, 2);
});

test("previewTransactions: product_invalid_response when a page returns more rows than the total", async (t) => {
  t.after(() => mock.restoreAll());

  const client = fakeClient({
    transactionsGet: async () =>
      pageResponse({
        total: 10,
        txns: Array.from({ length: TRANSACTION_PAGE_COUNT }, (_, i) =>
          txn({ transaction_id: `txn-${i}` }),
        ),
        requestId: "req-over",
      }),
  });

  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_invalid_response",
  );
});

test("previewTransactions: merges accounts by account_id across pages, never drops later accounts", async (t) => {
  t.after(() => mock.restoreAll());

  let call = 0;
  const client = fakeClient({
    transactionsGet: async () => {
      call += 1;
      const accounts =
        call === 1
          ? [creditAccount({ account_id: "acct-a", name: "Credit A" })]
          : [creditAccount({ account_id: "acct-b", name: "Credit B" })];
      const txns = Array.from({ length: TRANSACTION_PAGE_COUNT }, (_, i) =>
        txn({ transaction_id: `txn-${call}-${i}` }),
      );
      return pageResponse({ total: 500, txns, accounts, requestId: `req-${call}` });
    },
  });

  const res = await previewTransactions(
    "access-test",
    { startDate: "2024-01-01", endDate: "2024-12-31" },
    { client },
  );

  // The account that only appears on the LATER page must survive.
  const ids = res.data.accounts.map((a) => a.account_id).sort();
  assert.deepEqual(ids, ["acct-a", "acct-b"]);
});

test("previewTransactions: a beforeRequest that never resolves never dispatches the provider", async (t) => {
  t.after(() => mock.restoreAll());

  t.mock.timers.enable({ apis: ["setTimeout"] });

  let call = 0;
  const client = fakeClient({
    transactionsGet: async () => {
      call += 1;
      return pageResponse({ total: 1, txns: [txn({ transaction_id: "txn-1" })], requestId: "req-1" });
    },
  });

  // The hook never settles, so the provider call must never be made; the
  // deadline timer fires and throws the fixed safe error instead.
  const pending = previewTransactions(
    "access-test",
    {
      startDate: "2024-01-01",
      endDate: "2024-12-31",
      beforeRequest: () => new Promise<void>(() => {}),
    },
    { client },
  );

  t.mock.timers.tick(TRANSACTION_MAX_MS + 1);
  await assert.rejects(
    pending,
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
  assert.equal(call, 0);
});

test("previewTransactions: recomputes the per-request timeout AFTER a slow hook", async (t) => {
  t.after(() => mock.restoreAll());

  let now = 1_000;
  mock.method(performance, "now", () => now);

  let capturedTimeout: number | undefined;
  const client = fakeClient({
    transactionsGet: async (_req: unknown, opts?: { timeout?: number }) => {
      capturedTimeout = opts?.timeout;
      return pageResponse({ total: 1, txns: [txn({ transaction_id: "txn-1" })], requestId: "req-1" });
    },
  });

  await previewTransactions(
    "access-test",
    {
      startDate: "2024-01-01",
      endDate: "2024-12-31",
      beforeRequest: async () => {
        now += 1_000;
      },
    },
    { client },
  );

  // The timeout must be computed from the REMAINING budget (after the hook),
  // capped by AXIOS_TIMEOUT_MS, never the pre-hook full remaining.
  const expected = Math.max(
    1,
    Math.min(AXIOS_TIMEOUT_MS, TRANSACTION_MAX_MS - 1_000),
  );
  assert.equal(capturedTimeout, expected);
});

// ---------------------------------------------------------------------------
// Date validation: strict ISO, <= 365 day range, no future.
// ---------------------------------------------------------------------------
test("validateTransactionPreviewDates: accepts a valid past range", () => {
  assert.doesNotThrow(() => validateTransactionPreviewDates("2024-01-01", "2024-12-31"));
  assert.doesNotThrow(() => validateTransactionPreviewDates("2024-01-01", "2024-01-01"));
});

test("validateTransactionPreviewDates: rejects non-strict ISO dates", () => {
  assert.throws(() => validateTransactionPreviewDates("2024/01/01", "2024-12-31"), TypeError);
  assert.throws(() => validateTransactionPreviewDates("2024-1-1", "2024-12-31"), TypeError);
  assert.throws(() => validateTransactionPreviewDates("abc", "2024-12-31"), TypeError);
  assert.throws(() => validateTransactionPreviewDates("2024-02-30", "2024-03-01"), TypeError);
});

test("validateTransactionPreviewDates: rejects start after end", () => {
  assert.throws(
    () => validateTransactionPreviewDates("2024-12-31", "2024-01-01"),
    /startDate must not be after endDate/,
  );
});

test("validateTransactionPreviewDates: rejects a range over 365 days", () => {
  assert.throws(
    () => validateTransactionPreviewDates("2023-01-01", "2024-12-31"),
    /date range exceeds 365 days/,
  );
});

test("validateTransactionPreviewDates: rejects future endpoints", () => {
  const nowMs = Date.now();
  const localIso = (d: Date) => {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const thirtyDaysAgo = localIso(new Date(nowMs - 30 * 86_400_000));
  const tomorrow = localIso(new Date(nowMs + 86_400_000));
  assert.throws(() => validateTransactionPreviewDates(thirtyDaysAgo, tomorrow), /future/);
  assert.throws(() => validateTransactionPreviewDates(tomorrow, tomorrow), /future/);
});

// ---------------------------------------------------------------------------
// Provider contract validation: total_transactions must be a non-negative int.
// ---------------------------------------------------------------------------
test("previewTransactions: rejects a non-integer total_transactions", async (t) => {
  t.after(() => mock.restoreAll());

  const client = fakeClient({
    transactionsGet: async () => pageResponse({ total: -1, txns: [] }),
  });

  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) => err instanceof PlaidAdapterError && err.code === "product_invalid_response",
  );

  const client2 = fakeClient({
    transactionsGet: async () => pageResponse({ total: 1.5, txns: [] }),
  });

  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client: client2 }),
    (err: unknown) => err instanceof PlaidAdapterError && err.code === "product_invalid_response",
  );
});

// ---------------------------------------------------------------------------
// The adapter must not swallow provider errors (the caller sanitizes).
// ---------------------------------------------------------------------------
test("previewTransactions: propagates provider errors untouched", async (t) => {
  t.after(() => mock.restoreAll());

  const providerErr = new Error("PROVIDER_DOWN");
  const client = fakeClient({
    transactionsGet: async () => {
      throw providerErr;
    },
  });

  await assert.rejects(
    previewTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) => err === providerErr,
  );
});

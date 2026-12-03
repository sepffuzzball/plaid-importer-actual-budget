import { test, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { inspect } from "node:util";

import type { PlaidClient } from "./plaidApi.js";

// These modules import the config singleton (which validates env), so set the
// minimum env before pulling them in.
process.env.APP_URL ??= "http://localhost:8080";
process.env.APP_USER ??= "test";
process.env.APP_PASSWORD ??= "test";
process.env.SESSION_SECRET ??= "x".repeat(32);
process.env.PLAID_CLIENT_ID ??= "test";
process.env.PLAID_SECRET ??= "test";
process.env.TOKEN_ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");

const { plaid } = await import("../plaid/client.js");
const {
  fetchBalances,
  fetchLiabilities,
  fetchRecurring,
  fetchHoldings,
  fetchInvestmentTransactions,
  listStatements,
  downloadStatement,
  refreshStatements,
  refreshTransactions,
  refreshInvestments,
  createAssetReport,
  getAssetReport,
  downloadAssetReport,
  refreshAssetReport,
  removeAssetReport,
  AXIOS_TIMEOUT_MS,
  PDF_MAX_BYTES,
  JSON_MAX_BYTES,
  INVESTMENT_PAGE_COUNT,
  INVESTMENT_MAX_PAGES,
  INVESTMENT_MAX_BYTES,
  INVESTMENT_MAX_MS,
  AssetReportHandle,
  PlaidAdapterError,
} = await import("./plaidApi.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
type Obj = Record<string, unknown>;

const MIB = 1024 * 1024;

function assertOnlyKeys(obj: Obj, keys: readonly string[], label?: string): void {
  const actual = Object.keys(obj).sort();
  const expected = [...keys].sort();
  assert.deepEqual(actual, expected, label ?? "unexpected keys on object");
}

/** A fake PlaidClient with the methods used in a single test. */
function fakeClient(methods: Obj): PlaidClient {
  return methods as unknown as PlaidClient;
}

function account(overrides: Obj = {}): Obj {
  return {
    account_id: "acct-1",
    name: "Checking",
    mask: "1234",
    type: "depository",
    subtype: "checking",
    balances: {
      current: 100.25,
      available: 90.25,
      limit: 500,
      iso_currency_code: "USD",
      unofficial_currency_code: null,
      last_updated_datetime: "2024-01-01T00:00:00Z",
    },
    ...overrides,
  };
}

function investmentTransaction(seed = 0, index = 0): Obj {
  return {
    investment_transaction_id: `txn-${seed}-${index}`,
    account_id: "acct-1",
    security_id: "sec-1",
    date: "2024-01-01",
    name: "Buy",
    quantity: 1,
    amount: -100,
    price: 100,
    fees: 0,
    type: "buy",
    subtype: "buy",
    iso_currency_code: "USD",
    unofficial_currency_code: null,
  };
}

function txnPage(count: number, seed = 0): Obj[] {
  const out: Obj[] = [];
  for (let i = 0; i < count; i++) out.push(investmentTransaction(seed, i));
  return out;
}

function investmentAccount(id = "acct-1", name = "Brokerage", overrides: Obj = {}): Obj {
  return {
    account_id: id,
    name,
    mask: "0000",
    type: "investment",
    subtype: "brokerage",
    balances: {
      current: 5000,
      available: 5000,
      limit: null,
      iso_currency_code: "USD",
      unofficial_currency_code: null,
      margin_loan_amount: 0,
    },
    ...overrides,
  };
}

function security(id = "sec-1", name = "Acme", overrides: Obj = {}): Obj {
  return {
    security_id: id,
    name,
    type: "equity",
    subtype: "common stock",
    ticker_symbol: "ACME",
    isin: "US0000000000",
    cusip: "000000000",
    sedol: "0000000",
    close_price: 101,
    close_price_as_of: "2024-01-01",
    iso_currency_code: "USD",
    unofficial_currency_code: null,
    market_identifier_code: "XNAS",
    cfi_code: "ESVUFR",
    proxy_security_id: null,
    is_cash_equivalent: false,
    ...overrides,
  };
}

/**
 * Builds the raw JSON text the SDK returns for an investment-transactions page.
 * In production the adapter requests responseType "text" with an identity
 * transformResponse, so the SDK hands back the unparsed body string.
 */
function rawPage(opts: {
  total: number;
  txs: Obj[];
  requestId?: string;
  securities?: Obj[];
  accounts?: Obj[];
  extra?: Obj;
}): { data: string } {
  const body: Obj = {
    item: { item_id: "item-1" },
    accounts: opts.accounts ?? [],
    securities: opts.securities ?? [],
    investment_transactions: opts.txs,
    total_investment_transactions: opts.total,
    request_id: opts.requestId ?? "req-1",
    ...opts.extra,
  };
  return { data: JSON.stringify(body) };
}

// ---------------------------------------------------------------------------
// fetchBalances
// ---------------------------------------------------------------------------
test("fetchBalances: normalizes accounts, strips nested sentinel tokens, preserves null/currency", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "accountsBalanceGet", async (req: unknown) => {
    captured = req as Obj;
    return {
      data: {
        item: { item_id: "item-1" },
        request_id: "req-bal",
        accounts: [
          account({
            access_token: "at-sentinel",
            public_token: "pt-sentinel",
            item: { item_id: "x" },
            numbers: { ach: { account: "010101" } },
            balances: {
              current: null,
              available: 123.45,
              limit: null,
              iso_currency_code: "USD",
              unofficial_currency_code: null,
              last_updated_datetime: "2024-02-02T00:00:00Z",
              access_token: "at-nested",
            },
          }),
        ],
      },
    };
  }) as unknown;

  const res = await fetchBalances("access-test");

  assert.equal(captured?.access_token, "access-test");
  assert.ok(!("options" in (captured as Obj)));
  assert.equal(res.requestId, "req-bal");
  const acct = res.data.accounts[0]!;
  assertOnlyKeys(acct as Obj, ["account_id", "name", "mask", "type", "subtype", "balances"]);
  assertOnlyKeys(acct.balances as Obj, [
    "current",
    "available",
    "limit",
    "iso_currency_code",
    "unofficial_currency_code",
    "last_updated_datetime",
  ]);
  assert.equal(acct.balances.current, null);
  assert.equal(acct.balances.available, 123.45);
  assert.equal(acct.balances.limit, null);
  assert.equal(acct.balances.iso_currency_code, "USD");
  assert.equal(acct.balances.unofficial_currency_code, null);
});

test("fetchBalances: passes account_ids in options and honors an injected client", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  const client = fakeClient({
    accountsBalanceGet: async (req: unknown) => {
      captured = req as Obj;
      return {
        data: {
          item: {},
          accounts: [
            account({
              balances: {
                current: 5,
                available: 5,
                limit: null,
                iso_currency_code: "USD",
                unofficial_currency_code: null,
              },
            }),
          ],
          request_id: "req-x",
        },
      };
    },
  });

  const res = await fetchBalances("access-test", ["acct-1"], { client });

  assert.deepEqual(captured, {
    access_token: "access-test",
    options: { account_ids: ["acct-1"] },
  });
  assert.deepEqual(res.data.accounts.map((a) => a.account_id), ["acct-1"]);
});

// ---------------------------------------------------------------------------
// fetchLiabilities
// ---------------------------------------------------------------------------
test("fetchLiabilities: normalizes credit/mortgage/student and drops address/account number", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "liabilitiesGet", async (req: unknown) => {
    captured = req as Obj;
    return {
      data: {
        item: { item_id: "item-1" },
        request_id: "req-lia",
        accounts: [account()],
        liabilities: {
          credit: [
            {
              account_id: "acct-credit",
              is_overdue: false,
              last_payment_amount: 50,
              last_payment_date: "2024-01-01",
              last_statement_issue_date: "2024-01-10",
              last_statement_balance: 1200.5,
              minimum_payment_amount: 25,
              next_payment_due_date: "2024-02-01",
              aprs: [
                {
                  apr_percentage: 19.99,
                  apr_type: "purchase_apr",
                  balance_subject_to_apr: 900,
                  interest_charge_amount: 12.34,
                },
              ],
            },
          ],
          mortgage: [
            {
              account_id: "acct-mort",
              account_number: "010101",
              property_address: {
                street: "1 Main St",
                city: "X",
                region: "CA",
                postal_code: "00000",
                country: "US",
              },
              interest_rate: { percentage: 3.5, type: "fixed" },
              current_late_fee: 0,
              escrow_balance: 500,
              has_pmi: false,
              has_prepayment_penalty: true,
              last_payment_amount: 1800,
              last_payment_date: "2024-01-01",
              loan_type_description: "conventional",
              loan_term: "30 year",
              maturity_date: "2054-01-01",
              next_monthly_payment: 1800,
              next_payment_due_date: "2024-02-01",
              origination_date: "2024-01-01",
              origination_principal_amount: 300000,
              past_due_amount: 0,
              ytd_interest_paid: 100,
              ytd_principal_paid: 200,
            },
          ],
          student: [
            {
              account_id: "acct-stud",
              account_number: "010101",
              guarantor: "Dept of Ed",
              servicer_address: { city: "X" },
              last_statement_balance: 8000,
              disbursement_dates: ["2020-01-01"],
              expected_payoff_date: "2030-01-01",
              interest_rate_percentage: 5.5,
              is_overdue: false,
              last_payment_amount: 100,
              last_payment_date: "2024-01-01",
              last_statement_issue_date: "2024-01-10",
              loan_name: "Direct Loan",
              loan_status: { end_date: null, type: "repayment" },
              minimum_payment_amount: 50,
              next_payment_due_date: "2024-02-01",
              origination_date: "2020-01-01",
              origination_principal_amount: 10000,
              outstanding_interest_amount: 200,
              ytd_interest_paid: 10,
              ytd_principal_paid: 20,
            },
          ],
        },
      },
    };
  }) as unknown;

  const res = await fetchLiabilities("access-test");

  assert.equal(captured?.access_token, "access-test");
  assert.ok(!("options" in (captured as Obj)));
  assert.equal(res.requestId, "req-lia");

  const credit = res.data.liabilities.credit![0]!;
  assertOnlyKeys(credit as Obj, ["account_id", "is_overdue", "last_payment_amount", "last_payment_date", "last_statement_issue_date", "last_statement_balance", "minimum_payment_amount", "next_payment_due_date", "aprs"]);
  assertOnlyKeys(credit.aprs[0] as Obj, ["apr_percentage", "apr_type", "balance_subject_to_apr", "interest_charge_amount"]);
  assert.equal(credit.aprs[0]!.interest_charge_amount, 12.34);

  const mortgage = res.data.liabilities.mortgage![0]!;
  assert.ok(!("account_number" in mortgage));
  assert.ok(!("property_address" in mortgage));
  assertOnlyKeys(mortgage as Obj, ["account_id", "current_late_fee", "escrow_balance", "has_pmi", "has_prepayment_penalty", "interest_rate", "last_payment_amount", "last_payment_date", "loan_type_description", "loan_term", "maturity_date", "next_monthly_payment", "next_payment_due_date", "origination_date", "origination_principal_amount", "past_due_amount", "ytd_interest_paid", "ytd_principal_paid"]);
  assert.deepEqual(mortgage.interest_rate, { percentage: 3.5, type: "fixed" });

  const student = res.data.liabilities.student![0]!;
  assert.ok(!("account_number" in student));
  assert.ok(!("guarantor" in student));
  assert.ok(!("servicer_address" in student));
  assertOnlyKeys(student as Obj, ["account_id", "disbursement_dates", "expected_payoff_date", "interest_rate_percentage", "is_overdue", "last_payment_amount", "last_payment_date", "last_statement_balance", "last_statement_issue_date", "loan_name", "loan_status", "minimum_payment_amount", "next_payment_due_date", "origination_date", "origination_principal_amount", "outstanding_interest_amount", "ytd_interest_paid", "ytd_principal_paid"]);
  assert.deepEqual(student.loan_status, { end_date: null, type: "repayment" });
});

// ---------------------------------------------------------------------------
// fetchRecurring
// ---------------------------------------------------------------------------
test("fetchRecurring: normalizes streams and drops auth/category data", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "transactionsRecurringGet", async (req: unknown) => {
    captured = req as Obj;
    return {
      data: {
        updated_datetime: "2024-01-01T00:00:00Z",
        request_id: "req-rec",
        inflow_streams: [stream()],
        outflow_streams: [],
      },
    };
  }) as unknown;

  const res = await fetchRecurring("access-test", ["acct-1"]);

  assert.deepEqual(captured, { access_token: "access-test", account_ids: ["acct-1"] });
  assert.equal(res.requestId, "req-rec");
  const s = res.data.inflow_streams[0]!;
  assertOnlyKeys(s as Obj, ["stream_id", "account_id", "description", "merchant_name", "frequency", "status", "is_active", "first_date", "last_date", "predicted_next_date", "average_amount", "last_amount"]);
  assert.ok(!("category" in s));
  assert.ok(!("transaction_ids" in s));
  assertOnlyKeys(s.average_amount as Obj, ["amount", "iso_currency_code", "unofficial_currency_code"]);
  assert.equal(s.average_amount.iso_currency_code, "USD");

  function stream(): Obj {
    return {
      stream_id: "stream-1",
      account_id: "acct-1",
      category: ["Shops"],
      category_id: "10000000",
      description: "Ezpass",
      merchant_name: "Ezpass",
      first_date: "2024-01-01",
      last_date: "2024-03-01",
      predicted_next_date: "2024-04-01",
      frequency: "MONTHLY",
      transaction_ids: ["t1", "t2"],
      average_amount: { amount: 18, iso_currency_code: "USD", unofficial_currency_code: null },
      last_amount: { amount: 18, iso_currency_code: "USD", unofficial_currency_code: null },
      is_active: true,
      status: "MATURE",
      is_user_modified: false,
      personal_finance_category: { primary: "x" },
    };
  }
});

// ---------------------------------------------------------------------------
// fetchHoldings
// ---------------------------------------------------------------------------
test("fetchHoldings: normalizes holdings/securities to public identifiers only", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "investmentsHoldingsGet", async (req: unknown) => {
    captured = req as Obj;
    return {
      data: {
        item: {},
        request_id: "req-hold",
        accounts: [investmentAccount()],
        holdings: [
          {
            account_id: "acct-1",
            security_id: "sec-1",
            institution_price: 100,
            institution_price_as_of: "2024-01-01",
            institution_value: 10000,
            cost_basis: 9000,
            quantity: 100,
            iso_currency_code: "USD",
            unofficial_currency_code: null,
          },
        ],
        securities: [
          {
            security_id: "sec-1",
            institution_security_id: "inst-sec",
            institution_id: "ins-1",
            isin: "US0000000000",
            cusip: "000000000",
            sedol: "0000000",
            name: "Acme",
            ticker_symbol: "ACME",
            type: "equity",
            subtype: "common stock",
            close_price: 101,
            close_price_as_of: "2024-01-01",
            iso_currency_code: "USD",
            unofficial_currency_code: null,
            market_identifier_code: "XNAS",
            cfi_code: "ESVUFR",
            is_cash_equivalent: false,
          },
        ],
      },
    };
  }) as unknown;

  const res = await fetchHoldings("access-test");

  assert.equal(captured?.access_token, "access-test");
  assert.ok(!("options" in (captured as Obj)));
  assert.equal(res.requestId, "req-hold");
  assertOnlyKeys(res.data.holdings[0] as Obj, ["account_id", "security_id", "institution_price", "institution_price_as_of", "institution_value", "cost_basis", "quantity", "iso_currency_code", "unofficial_currency_code"]);
  const sec = res.data.securities[0]!;
  assertOnlyKeys(sec as Obj, ["security_id", "name", "type", "subtype", "ticker_symbol", "isin", "cusip", "sedol", "close_price", "close_price_as_of", "iso_currency_code", "unofficial_currency_code", "market_identifier_code", "cfi_code", "proxy_security_id", "is_cash_equivalent"]);
  assert.ok(!("institution_security_id" in sec));
  assert.ok(!("institution_id" in sec));
  assert.equal(sec.close_price, 101);
});

// ---------------------------------------------------------------------------
// fetchInvestmentTransactions
// ---------------------------------------------------------------------------
test("fetchInvestmentTransactions: requests page count 250, advances offset by real rows, merges accounts/securities and sends an AbortSignal", async (t) => {
  t.after(() => mock.restoreAll());

  const offsets: number[] = [];
  const requestedCounts: number[] = [];
  const beforeCalls: number[] = [];
  let call = 0;
  const client = fakeClient({
    investmentsTransactionsGet: async (req: Obj, options: Obj) => {
      call += 1;
      const pagination = req.options as Obj;
      offsets.push(pagination.offset as number);
      requestedCounts.push(pagination.count as number);
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(options.responseType, "text");
      assert.ok(Array.isArray(options.transformResponse) && options.transformResponse.length === 1);
      assert.equal(typeof options.timeout, "number");
      if (call === 1) {
        return rawPage({
          total: 500,
          txs: txnPage(250, 1),
          requestId: "req-p1",
          accounts: [investmentAccount("acct-1", "Old"), investmentAccount("acct-2", "Two")],
          securities: [security("sec-1", "Acme")],
        });
      }
      return rawPage({
        total: 500,
        txs: txnPage(250, 2),
        requestId: "req-p2",
        accounts: [investmentAccount("acct-1", "New")],
        securities: [security("sec-1", "Renamed"), security("sec-2", "Beta")],
      });
    },
  });

  const res = await fetchInvestmentTransactions(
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

  assert.deepEqual(offsets, [0, INVESTMENT_PAGE_COUNT]);
  assert.deepEqual(requestedCounts, [INVESTMENT_PAGE_COUNT, INVESTMENT_PAGE_COUNT]);
  assert.deepEqual(beforeCalls, [0, 1]);
  assert.equal(res.data.investment_transactions.length, 500);
  assert.equal(res.data.investment_transactions[0]!.investment_transaction_id, "txn-1-0");
  assert.equal(res.data.investment_transactions[499]!.investment_transaction_id, "txn-2-249");
  assert.equal(res.requestId, "req-p2");
  // accounts / securities are merged across ALL pages; a duplicate id is
  // replaced by the later page so the result holds a single unique entry.
  assert.deepEqual(res.data.accounts.map((a) => a.account_id).sort(), ["acct-1", "acct-2"]);
  assert.deepEqual(res.data.securities.map((s) => s.security_id).sort(), ["sec-1", "sec-2"]);
  assert.equal(res.data.accounts.find((a) => a.account_id === "acct-1")!.name, "New");
  assert.equal(res.data.securities.find((s) => s.security_id === "sec-1")!.name, "Renamed");
});

test("fetchInvestmentTransactions: short pages do not skip records (offset advances by returned rows)", async (t) => {
  t.after(() => mock.restoreAll());

  const offsets: number[] = [];
  let call = 0;
  const client = fakeClient({
    investmentsTransactionsGet: async (req: Obj) => {
      call += 1;
      const pagination = req.options as Obj;
      offsets.push(pagination.offset as number);
      if (call === 1) {
        return rawPage({ total: 400, txs: txnPage(100, 1), requestId: "req-1" });
      }
      return rawPage({ total: 400, txs: txnPage(300, 2), requestId: "req-2" });
    },
  });

  const res = await fetchInvestmentTransactions(
    "access-test",
    { startDate: "2024-01-01", endDate: "2024-12-31" },
    { client },
  );

  assert.deepEqual(offsets, [0, 100]);
  assert.equal(res.data.investment_transactions.length, 400);
  assert.equal(res.requestId, "req-2");
});

test("fetchInvestmentTransactions: validates total is a non-negative integer", async (t) => {
  t.after(() => mock.restoreAll());

  const client = fakeClient({
    investmentsTransactionsGet: async () => rawPage({ total: -1, txs: [] }),
  });

  await assert.rejects(
    fetchInvestmentTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_invalid_response",
  );

  const client2 = fakeClient({
    investmentsTransactionsGet: async () => rawPage({ total: 1.5, txs: [] }),
  });

  await assert.rejects(
    fetchInvestmentTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client: client2 }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_invalid_response",
  );
});

test("fetchInvestmentTransactions: rejects a provider-declared total that changes between pages", async (t) => {
  t.after(() => mock.restoreAll());

  let call = 0;
  const client = fakeClient({
    investmentsTransactionsGet: async () => {
      call += 1;
      return call === 1
        ? rawPage({ total: 500, txs: txnPage(250, 1) })
        : rawPage({ total: 600, txs: txnPage(250, 2) });
    },
  });

  await assert.rejects(
    fetchInvestmentTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_invalid_response",
  );
});

test("fetchInvestmentTransactions: rejects no-progress pagination", async (t) => {
  t.after(() => mock.restoreAll());

  let call = 0;
  const client = fakeClient({
    investmentsTransactionsGet: async () => {
      call += 1;
      if (call === 1) return rawPage({ total: 300, txs: txnPage(250, 1) });
      return rawPage({ total: 300, txs: [] });
    },
  });

  await assert.rejects(
    fetchInvestmentTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_no_progress",
  );
});

test("fetchInvestmentTransactions: throws product_limit_exceeded on the page cap", async (t) => {
  t.after(() => mock.restoreAll());

  let call = 0;
  const client = fakeClient({
    investmentsTransactionsGet: async () => {
      call += 1;
      return rawPage({ total: 5001, txs: txnPage(250, call), requestId: `req-${call}` });
    },
  });

  await assert.rejects(
    fetchInvestmentTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
  assert.equal(call, INVESTMENT_MAX_PAGES);
});

test("fetchInvestmentTransactions: rejects an oversized single raw response before it can be parsed", async (t) => {
  t.after(() => mock.restoreAll());

  const filler = "x".repeat(INVESTMENT_MAX_BYTES + 1);
  const client = fakeClient({
    investmentsTransactionsGet: async () =>
      rawPage({ total: 0, txs: [], extra: { pad: filler } }),
  });

  await assert.rejects(
    fetchInvestmentTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
});

test("fetchInvestmentTransactions: rejects when two pages individually fit but their combined body exceeds the budget, and shrinks maxContentLength per page", async (t) => {
  t.after(() => mock.restoreAll());

  const filler = "x".repeat(6 * MIB);
  const maxContentLengths: number[] = [];
  let call = 0;
  const client = fakeClient({
    investmentsTransactionsGet: async (_req: Obj, options: Obj) => {
      call += 1;
      maxContentLengths.push(options.maxContentLength as number);
      if (call === 1) {
        return rawPage({ total: 500, txs: txnPage(250, 1), extra: { pad: filler } });
      }
      return rawPage({ total: 500, txs: txnPage(250, 2), extra: { pad: filler } });
    },
  });

  await assert.rejects(
    fetchInvestmentTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );

  assert.equal(call, 2);
  assert.equal(maxContentLengths[0], INVESTMENT_MAX_BYTES);
  assert.ok(maxContentLengths[1]! < maxContentLengths[0]!, "the per-page cap must shrink");
});

test("fetchInvestmentTransactions: throws product_limit_exceeded on the record cap", async (t) => {
  t.after(() => mock.restoreAll());

  // A single page that returns more rows than the provider declared would make
  // offset exceed INVESTMENT_MAX_RECORDS, which is the record cap.
  const over = 5_001;
  const client = fakeClient({
    investmentsTransactionsGet: async () =>
      rawPage({ total: over, txs: txnPage(over, 1) }),
  });

  await assert.rejects(
    fetchInvestmentTransactions("access-test", { startDate: "2024-01-01", endDate: "2024-12-31" }, { client }),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
});

test("fetchInvestmentTransactions: rejects a late final page once the deadline elapses", async (t) => {
  t.after(() => mock.restoreAll());

  let now = 1_000;
  let call = 0;
  const client = fakeClient({
    investmentsTransactionsGet: async () => {
      call += 1;
      // Simulate the deadline passing during the request.
      now += INVESTMENT_MAX_MS + 1;
      return rawPage({ total: 500, txs: txnPage(250, call), requestId: `req-${call}` });
    },
  });

  await assert.rejects(
    fetchInvestmentTransactions(
      "access-test",
      {
        startDate: "2024-01-01",
        endDate: "2024-12-31",
        deadline: { clock: () => now },
      },
      { client },
    ),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
  assert.equal(call, 1);
});

test("fetchInvestmentTransactions: a slow beforeRequest hook cannot start the next request", async (t) => {
  t.after(() => mock.restoreAll());

  let now = 1_000;
  let requests = 0;
  const client = fakeClient({
    investmentsTransactionsGet: async () => {
      requests += 1;
      return rawPage({ total: 0, txs: [] });
    },
  });

  await assert.rejects(
    fetchInvestmentTransactions(
      "access-test",
      {
        startDate: "2024-01-01",
        endDate: "2024-12-31",
        beforeRequest: async () => {
          // The hook outlives the deadline.
          now += INVESTMENT_MAX_MS + 1;
        },
        deadline: { clock: () => now },
      },
      { client },
    ),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
  assert.equal(requests, 0);
});

test("fetchInvestmentTransactions: aborts the in-flight request when the deadline passes", async (t) => {
  t.after(() => mock.restoreAll());

  let now = 1_000;
  let aborted = false;
  const scheduled: Array<() => void> = [];
  const client = fakeClient({
    investmentsTransactionsGet: async (_req: Obj, options: Obj) => {
      const signal = options.signal as AbortSignal;
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      // Simulate the timer firing as the deadline passes.
      now += INVESTMENT_MAX_MS + 1;
      for (const cb of scheduled.splice(0)) cb();
      return rawPage({ total: 0, txs: [] });
    },
  });

  await assert.rejects(
    fetchInvestmentTransactions(
      "access-test",
      {
        startDate: "2024-01-01",
        endDate: "2024-12-31",
        deadline: {
          clock: () => now,
          setTimer: (fn: () => void) => {
            scheduled.push(fn);
            return scheduled.length - 1;
          },
          clearTimer: () => {},
        },
      },
      { client },
    ),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
  assert.equal(aborted, true);
});

// ---------------------------------------------------------------------------
// listStatements / downloadStatement
// ---------------------------------------------------------------------------
test("listStatements: returns institution label and statement metadata", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "statementsList", async (req: unknown) => {
    captured = req as Obj;
    return {
      data: {
        institution_id: "ins-1",
        institution_name: "First Bank",
        item_id: "item-1",
        request_id: "req-stmt",
        accounts: [
          {
            account_id: "acct-1",
            account_mask: "1234",
            account_name: "Checking",
            account_official_name: "Everyday Checking",
            account_type: "depository",
            account_subtype: "checking",
            statements: [
              { statement_id: "stmt-1", date_posted: "2024-01-01", month: 1, year: 2024 },
            ],
          },
        ],
      },
    };
  }) as unknown;

  const res = await listStatements("access-test");

  assert.deepEqual(captured, { access_token: "access-test" });
  assert.equal(res.requestId, "req-stmt");
  assert.equal(res.data.institution_name, "First Bank");
  const acct = res.data.accounts[0]!;
  assertOnlyKeys(acct as Obj, ["account_id", "account_mask", "account_name", "account_official_name", "account_type", "account_subtype", "statements"]);
  assertOnlyKeys(acct.statements[0] as Obj, ["statement_id", "date_posted", "month", "year"]);
  assert.equal(acct.statements[0]!.statement_id, "stmt-1");
});

test("downloadStatement: sends PDF response options, validates %PDF-, caps the size, and returns the Plaid-Request-ID header", async (t) => {
  t.after(() => mock.restoreAll());

  let capturedOptions: Obj | undefined;
  mock.method(plaid, "statementsDownload", async (req: unknown, options: unknown) => {
    capturedOptions = options as Obj;
    return {
      data: Buffer.from("%PDF-1.7\n%stuff\n", "latin1"),
      headers: { "plaid-request-id": "pdf-req-1" },
    };
  }) as unknown;

  const res = await downloadStatement("access-test", "stmt-1");
  assert.equal(capturedOptions?.responseType, "arraybuffer");
  assert.equal(capturedOptions?.maxContentLength, PDF_MAX_BYTES);
  assert.equal(capturedOptions?.timeout, AXIOS_TIMEOUT_MS);
  assert.equal(res.buffer.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.equal(res.requestId, "pdf-req-1");
});

test("downloadStatement: omits requestId when no Plaid-Request-ID header is present", async (t) => {
  t.after(() => mock.restoreAll());

  mock.method(plaid, "statementsDownload", async () => ({
    data: Buffer.from("%PDF-1.7\n", "latin1"),
  })) as unknown;

  const res = await downloadStatement("access-test", "stmt-1");
  assert.deepEqual(res, { buffer: res.buffer });
  assert.equal(res.requestId, undefined);
});

test("downloadStatement: throws product_invalid_response on a non-PDF body", async (t) => {
  t.after(() => mock.restoreAll());

  mock.method(plaid, "statementsDownload", async () => ({ data: Buffer.from("hello world", "latin1") })) as unknown;

  await assert.rejects(
    downloadStatement("access-test", "stmt-1"),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_invalid_response",
  );
});

test("downloadStatement: throws product_limit_exceeded when the PDF exceeds the size cap", async (t) => {
  t.after(() => mock.restoreAll());

  const big = Buffer.alloc(PDF_MAX_BYTES + 1, 0x25); // all '%'
  big.write("%PDF-", 0, "latin1");
  mock.method(plaid, "statementsDownload", async () => ({ data: big })) as unknown;

  await assert.rejects(
    downloadStatement("access-test", "stmt-1"),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_limit_exceeded",
  );
});

// ---------------------------------------------------------------------------
// refresh-only actions
// ---------------------------------------------------------------------------
test("refreshStatements: requests async statements refresh and returns requestId only", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "statementsRefresh", async (req: unknown) => {
    captured = req as Obj;
    return { data: { request_id: "req-refresh" } };
  }) as unknown;

  const res = await refreshStatements("access-test", "2024-01-01", "2024-12-31");
  assert.deepEqual(captured, { access_token: "access-test", start_date: "2024-01-01", end_date: "2024-12-31" });
  assert.deepEqual(res, { requestId: "req-refresh" });
});

test("refreshTransactions: requests a provider refresh and returns only the requestId ack (rows are retrieved separately)", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "transactionsRefresh", async (req: unknown) => {
    captured = req as Obj;
    return { data: { request_id: "req-tx" } };
  }) as unknown;

  const res = await refreshTransactions("access-test");
  assert.deepEqual(captured, { access_token: "access-test" });
  assert.deepEqual(res, { requestId: "req-tx" });
});

test("refreshInvestments: acknowledges the completed request and returns requestId only", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "investmentsRefresh", async (req: unknown) => {
    captured = req as Obj;
    return { data: { request_id: "req-inv" } };
  }) as unknown;

  const res = await refreshInvestments("access-test");
  assert.deepEqual(captured, { access_token: "access-test" });
  assert.deepEqual(res, { requestId: "req-inv" });
});

// ---------------------------------------------------------------------------
// Asset reports
// ---------------------------------------------------------------------------
test("createAssetReport: returns a handle with a private token, never serializable or enumerable", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "assetReportCreate", async (req: unknown) => {
    captured = req as Obj;
    return {
      data: {
        asset_report_id: "report-1",
        asset_report_token: "token-1",
        request_id: "req-1",
      },
    };
  }) as unknown;

  const res = await createAssetReport("access-test", 30);
  assert.deepEqual(captured, { access_tokens: ["access-test"], days_requested: 30 });
  assert.ok(res instanceof AssetReportHandle);
  assert.equal(res.reportId, "report-1");
  assert.equal(res.requestId, "req-1");
  assert.equal(res.getToken(), "token-1");

  // The token must never show up as an enumerable key or in serialized output.
  assert.deepEqual(Object.keys(res), ["reportId", "requestId"]);
  assert.deepEqual(JSON.parse(JSON.stringify(res)), { reportId: "report-1", requestId: "req-1" });
  assert.ok(!inspect(res).includes("token-1"), `inspect exposed the token: ${inspect(res)}`);
  assert.ok(!inspect(res).includes("asset_report_token"), "inspect exposed the token field");
});

test("createAssetReport: hides the private token even when no requestId is present", async (t) => {
  t.after(() => mock.restoreAll());

  mock.method(plaid, "assetReportCreate", async () => ({
    data: { asset_report_id: "report-1", asset_report_token: "token-1" },
  })) as unknown;

  const res = await createAssetReport("access-test", 30);
  assert.deepEqual(Object.keys(res), ["reportId"]);
  assert.deepEqual(JSON.parse(JSON.stringify(res)), { reportId: "report-1" });
  assert.equal(res.getToken(), "token-1");
  assert.ok(!inspect(res).includes("token-1"));
});

test("getAssetReport: returns report/date/days plus item/institution/account summaries with current & historical balances", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "assetReportGet", async (req: unknown) => {
    captured = req as Obj;
    return {
      data: {
        request_id: "req-ar",
        warnings: [],
        report: {
          asset_report_id: "report-1",
          date_generated: "2024-02-01T00:00:00Z",
          days_requested: 30,
          user: { first_name: "Jane", address: { data: {} } },
          items: [
            {
              item_id: "item-1",
              institution_name: "First Bank",
              institution_id: "ins-1",
              date_last_updated: "2024-02-01T00:00:00Z",
              accounts: [
                {
                  account_id: "acct-1",
                  name: "Checking",
                  official_name: "Everyday",
                  mask: "1234",
                  type: "depository",
                  subtype: "checking",
                  days_available: 30,
                  owners: [{ name: "Jane" }],
                  transactions: [{ amount: 1 }],
                  balances: {
                    current: 1000,
                    available: 900,
                    limit: 2000,
                    margin_loan_amount: null,
                    iso_currency_code: "USD",
                    unofficial_currency_code: null,
                  },
                  historical_balances: [
                    { date: "2024-01-01", current: 850, iso_currency_code: "USD", unofficial_currency_code: null },
                  ],
                },
              ],
            },
          ],
        },
      },
    };
  }) as unknown;

  const res = await getAssetReport("token-1");
  assert.deepEqual(captured, { asset_report_token: "token-1" });
  assert.equal(res.requestId, "req-ar");
  assertOnlyKeys(res.data as Obj, ["asset_report_id", "date_generated", "days_requested", "items"]);
  const item = res.data.items[0]!;
  assertOnlyKeys(item as Obj, ["item_id", "institution_name", "institution_id", "date_last_updated", "accounts"]);
  const acct = item.accounts[0]!;
  assertOnlyKeys(acct as Obj, ["account_id", "name", "official_name", "mask", "type", "subtype", "days_available", "balances", "historical_balances"]);
  assert.ok(!("owners" in acct));
  assert.ok(!("transactions" in acct));
  assert.deepEqual(acct.balances, {
    current: 1000,
    available: 900,
    limit: 2000,
    margin_loan_amount: null,
    iso_currency_code: "USD",
    unofficial_currency_code: null,
  });
  assertOnlyKeys(acct.historical_balances[0] as Obj, ["date", "current", "iso_currency_code", "unofficial_currency_code"]);
});

test("downloadAssetReport: sends PDF response options, validates %PDF-, and returns the Plaid-Request-ID header", async (t) => {
  t.after(() => mock.restoreAll());

  let capturedOptions: Obj | undefined;
  mock.method(plaid, "assetReportPdfGet", async (req: unknown, options: unknown) => {
    capturedOptions = options as Obj;
    return {
      data: Buffer.from("%PDF-1.4\n", "latin1"),
      headers: { "Plaid-Request-ID": "asset-pdf-req" },
    };
  }) as unknown;

  const res = await downloadAssetReport("token-1");
  assert.equal(capturedOptions?.responseType, "arraybuffer");
  assert.equal(capturedOptions?.maxContentLength, PDF_MAX_BYTES);
  assert.equal(capturedOptions?.timeout, AXIOS_TIMEOUT_MS);
  assert.equal(res.buffer.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.equal(res.requestId, "asset-pdf-req");
});

test("refreshAssetReport: returns a handle with a private token", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "assetReportRefresh", async (req: unknown) => {
    captured = req as Obj;
    return {
      data: {
        asset_report_id: "report-2",
        asset_report_token: "token-2",
        request_id: "req-2",
      },
    };
  }) as unknown;

  const res = await refreshAssetReport("token-1", 15);
  assert.deepEqual(captured, { asset_report_token: "token-1", days_requested: 15 });
  assert.ok(res instanceof AssetReportHandle);
  assert.equal(res.reportId, "report-2");
  assert.equal(res.requestId, "req-2");
  assert.equal(res.getToken(), "token-2");
  assert.deepEqual(Object.keys(res), ["reportId", "requestId"]);
  assert.deepEqual(JSON.parse(JSON.stringify(res)), { reportId: "report-2", requestId: "req-2" });
  assert.ok(!inspect(res).includes("token-2"));
});

test("removeAssetReport: verifies the provider reported removal and returns requestId only", async (t) => {
  t.after(() => mock.restoreAll());

  let captured: Obj | undefined;
  mock.method(plaid, "assetReportRemove", async (req: unknown) => {
    captured = req as Obj;
    return { data: { removed: true, request_id: "req-rm" } };
  }) as unknown;

  const res = await removeAssetReport("token-1");
  assert.deepEqual(captured, { asset_report_token: "token-1" });
  assert.deepEqual(res, { requestId: "req-rm" });
});

test("removeAssetReport: throws product_invalid_response when the provider did not report removal", async (t) => {
  t.after(() => mock.restoreAll());

  mock.method(plaid, "assetReportRemove", async () => ({
    data: { removed: false, request_id: "req-nope" },
  })) as unknown;

  await assert.rejects(
    removeAssetReport("token-1"),
    (err: unknown) =>
      err instanceof PlaidAdapterError && err.code === "product_invalid_response",
  );
});

test("removeAssetReport: forwards the injected signal and clamps the timeout to [1, AXIOS_TIMEOUT_MS]", async (t) => {
  t.after(() => mock.restoreAll());

  const capturedOptions: unknown[] = [];
  mock.method(plaid, "assetReportRemove", async (_req: unknown, options: unknown) => {
    capturedOptions.push(options);
    return { data: { removed: true, request_id: "req-rm" } };
  }) as unknown;

  const ac = new AbortController();
  await removeAssetReport("token-1", { signal: ac.signal, timeoutMs: 120_000 });
  await removeAssetReport("token-1", { signal: ac.signal, timeoutMs: 0 });
  await removeAssetReport("token-1", { signal: ac.signal });
  await removeAssetReport("token-1");

  const large = capturedOptions[0] as Obj;
  assert.equal(large.signal, ac.signal, "the signal identity must be forwarded");
  assert.equal(large.timeout, AXIOS_TIMEOUT_MS, "an oversized timeout clamps to AXIOS_TIMEOUT_MS");
  assert.equal(large.maxContentLength, JSON_MAX_BYTES, "READ_OPTIONS cap is preserved");

  const small = capturedOptions[1] as Obj;
  assert.equal(small.signal, ac.signal);
  assert.equal(small.timeout, 1, "a sub-1ms timeout clamps to 1");

  const withSignal = capturedOptions[2] as Obj;
  assert.equal(withSignal.signal, ac.signal);
  assert.equal(withSignal.timeout, AXIOS_TIMEOUT_MS, "signal-only options keep the default timeout");

  const defaultOpts = capturedOptions[3] as Obj;
  assert.equal(defaultOpts.timeout, AXIOS_TIMEOUT_MS, "no options keeps the default timeout");
  assert.ok(!("signal" in defaultOpts), "no signal field is added when none is provided");
});

// ---------------------------------------------------------------------------
// A single adapter must not swallow provider errors (caller sanitizes).
// ---------------------------------------------------------------------------
test("fetchBalances: propagates provider errors untouched", async (t) => {
  t.after(() => mock.restoreAll());

  const providerErr = new Error("PROVIDER_DOWN");
  mock.method(plaid, "accountsBalanceGet", async () => {
    throw providerErr;
  }) as unknown;

  await assert.rejects(fetchBalances("access-test"), (err: unknown) => err === providerErr);
});

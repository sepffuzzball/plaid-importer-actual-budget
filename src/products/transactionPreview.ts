/**
 * Read-only, date-ranged Plaid Transaction preview.
 *
 * This is a diagnostic surface: it fetches the same provider rows that the
 * Actual importer would consume (via `/transactions/get`, NOT the /sync cursor)
 * and returns them verbatim. It performs no dedup, no relabeling, no
 * reclassification, no financial import and no cursor write. It exists to let a
 * user see exactly which rows Plaid returned for a date range so a "missing"
 * credit-card interest/adjustment row can be investigated.
 *
 * Guarantees:
 *  - All provider rows are preserved regardless of category, merchant, type or
 *    sign. We only allowlist known JSON fields, so rows keep their raw values.
 *    Pending AND posted rows are both kept - this preview never filters on
 *    `pending` (nor on any mapping-level visibility flag).
 *  - `actualAmountCents` uses the EXACT sign/rounding of the existing Actual
 *    mapper (`-Math.round(amount * 100)`).
 *  - Pagination and hard transport bounds: 20 pages / 5000 records, cumulative
 *    10 MiB payload, 60s deadline. The offset advanced between pages is the
 *    ACTUAL number of rows returned (never the requested count), so a short or
 *    oversized page cannot create a gap. The page cap is NOT the only record
 *    guard: cumulative records are capped independently.
 *  - The provider must report ONE consistent `total_transactions` across every
 *    page; a change throws `product_invalid_response` instead of re-targeting
 *    and succeeding silently. A declared `total_transactions` above the record
 *    cap is rejected early, and any page that reports more rows than the total
 *    throws `product_invalid_response`. Accounts are merged by `account_id`
 *    across every page, so a later page can never add an account we drop.
 *  - Each page receive is capped by `maxContentLength` to the REMAINING byte
 *    budget, and the response is read as raw text so the byte accounting happens
 *    BEFORE JSON parsing.
 *  - The deadline is monotonic (`performance.now`), covers the hook, the request
 *    and any late final response, aborts the in-flight request via AbortSignal,
 *    and bounds the `beforeRequest` hook. If the hook consumes the whole budget,
 *    the provider call is NOT dispatched. No-progress or any over-limit
 *    condition throws a fixed safe adapter error - never a silently incomplete
 *    result.
 *  - No live Plaid calls, no Actual writes, no persistence side effects here.
 */

import type { AccountBase, TransactionsGetResponse } from "plaid";
import { performance } from "node:perf_hooks";

import {
  AXIOS_TIMEOUT_MS,
  PlaidAdapterError,
  type NormalizedAccountSummary,
  type PlaidClient,
} from "./plaidApi.js";
import { plaid as defaultPlaid } from "../plaid/client.js";

// ---------------------------------------------------------------------------
// Transport bounds. The deadline and payload caps mirror the investment
// transactions adapter so a hung provider or an oversized response cannot blow
// up the process, but with the record/page cap of the transactions product.
// ---------------------------------------------------------------------------
export const TRANSACTION_PAGE_COUNT = 250;
export const TRANSACTION_MAX_PAGES = 20;
export const TRANSACTION_MAX_RECORDS = 5_000;
export const TRANSACTION_MAX_BYTES = 10 * 1024 * 1024;
export const TRANSACTION_MAX_MS = 60_000;

const DAY_MS = 86_400_000;
const STRICT_DATE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------
// Safe adapter errors. These are the fixed, bounded errors surfaced to a
// caller/sanitizer; they never carry credentials.
// ---------------------------------------------------------------------------
function limitExceeded(message: string): PlaidAdapterError {
  return new PlaidAdapterError("product_limit_exceeded", message);
}

function noProgress(): PlaidAdapterError {
  return new PlaidAdapterError(
    "product_no_progress",
    "Plaid returned no transactions while more were expected",
  );
}

function invalidResponse(message: string): PlaidAdapterError {
  return new PlaidAdapterError("product_invalid_response", message);
}

// ---------------------------------------------------------------------------
// Client injection. The singleton is the default; tests may inject a fake.
// ---------------------------------------------------------------------------
export interface PreviewClientOptions {
  client?: PlaidClient;
}

function clientOf(options?: PreviewClientOptions): PlaidClient {
  return options?.client ?? defaultPlaid;
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------
function parseStrictDate(value: string): number {
  if (!STRICT_DATE.test(value)) {
    throw new TypeError(`expected date in YYYY-MM-DD format, got ${JSON.stringify(value)}`);
  }
  const [yearStr, monthStr, dayStr] = value.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const ts = Date.UTC(year, month - 1, day);
  const dt = new Date(ts);
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    throw new TypeError(`invalid calendar date ${JSON.stringify(value)}`);
  }
  return ts;
}

function localTodayIso(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * Validate the caller-supplied date range. Strict ISO YYYY-MM-DD, start not
 * after end, at most 365 calendar days, and neither endpoint in the future.
 * Invalid input is a TypeError (caller error), not a provider error.
 */
export function validateTransactionPreviewDates(
  startDate: string,
  endDate: string,
): void {
  const startTs = parseStrictDate(startDate);
  const endTs = parseStrictDate(endDate);
  if (startTs > endTs) {
    throw new TypeError("startDate must not be after endDate");
  }
  if ((endTs - startTs) / DAY_MS > 365) {
    throw new TypeError("date range exceeds 365 days");
  }
  const today = localTodayIso();
  for (const [label, value] of [
    ["startDate", startDate],
    ["endDate", endDate],
  ] as const) {
    if (value > today) {
      throw new TypeError(`${label} is in the future`);
    }
  }
}

// ---------------------------------------------------------------------------
// Preview transaction allowlist
// ---------------------------------------------------------------------------
export interface PreviewTransaction {
  transaction_id: string;
  account_id: string;
  date: string;
  authorized_date: string | null;
  name: string;
  merchant_name: string | null;
  amount: number;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
  pending: boolean;
  /** Exact sign/rounding of the existing Actual mapper: -Math.round(amount*100). */
  actualAmountCents: number;
}

function normalizePreviewTransaction(
  t: {
    transaction_id: string;
    account_id: string;
    date: string;
    authorized_date: string | null;
    name: string;
    merchant_name?: string | null;
    amount: number;
    iso_currency_code: string | null;
    unofficial_currency_code: string | null;
    pending: boolean;
  },
): PreviewTransaction {
  return {
    transaction_id: t.transaction_id,
    account_id: t.account_id,
    date: t.date,
    authorized_date: t.authorized_date,
    name: t.name,
    merchant_name: t.merchant_name ?? null,
    amount: t.amount,
    iso_currency_code: t.iso_currency_code,
    unofficial_currency_code: t.unofficial_currency_code,
    pending: t.pending,
    actualAmountCents: -Math.round(t.amount * 100),
  };
}

// ---------------------------------------------------------------------------
// Safe account summary (no routing numbers / identity; only public fields).
// ---------------------------------------------------------------------------
function normalizeSummaryAccount(a: AccountBase): NormalizedAccountSummary {
  return {
    account_id: a.account_id,
    name: a.name,
    mask: a.mask,
    type: a.type,
    subtype: a.subtype,
    balances: {
      current: a.balances.current,
      available: a.balances.available,
      limit: a.balances.limit,
      iso_currency_code: a.balances.iso_currency_code,
      unofficial_currency_code: a.balances.unofficial_currency_code,
      ...(a.balances.last_updated_datetime !== undefined
        ? { last_updated_datetime: a.balances.last_updated_datetime }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------
export interface PreviewTransactionsOptions {
  startDate: string;
  endDate: string;
  accountIds?: string[];
  /** Called before each page fetch so an effective-policy recheck can abort. */
  beforeRequest?: () => Promise<void> | void;
}

export interface PreviewTransactionData {
  transactions: PreviewTransaction[];
  totalTransactions: number;
  accounts: NormalizedAccountSummary[];
  source: "plaid_transactions_get";
  notice: "same_transactions_source_no_missing_row_guarantee";
}

// ---------------------------------------------------------------------------
// Deadline / raw-text helpers
// ---------------------------------------------------------------------------

/**
 * Run a page operation within `remainingMs`, reusing a single timer. If the
 * deadline fires first it aborts the in-flight request (via signal) and rejects
 * with the timeout error; otherwise it resolves normally. A provider/hook error
 * is propagated as-is (the timer is never the cause of that path).
 */
function withDeadline<T>(
  op: (signal: AbortSignal) => Promise<T>,
  remainingMs: number,
  onTimeout: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        controller.abort();
        reject(onTimeout());
      }
    }, Math.max(1, remainingMs));
    Promise.resolve()
      .then(() => op(controller.signal))
      .then(
        (value) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(value);
          }
        },
        (err: unknown) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        },
      );
  });
}

/**
 * The raw response body is read as text so we can bound the wire size BEFORE
 * any JSON parse. With `responseType: "text"` the SDK hands us the JSON string
 * (or, in unit tests, an already-parsed object); normalize both.
 */
function parseResponseBody(raw: unknown): TransactionsGetResponse {
  if (typeof raw === "string") {
    return JSON.parse(raw) as TransactionsGetResponse;
  }
  return raw as TransactionsGetResponse;
}

/** Byte length of the raw response, measured on text when possible. */
function rawByteLength(raw: unknown): number {
  if (typeof raw === "string") {
    return Buffer.byteLength(raw, "utf8");
  }
  return Buffer.byteLength(JSON.stringify(raw), "utf8");
}

/** Detect a single response that tripped the per-request content-length cap. */
function isContentTooLarge(err: unknown): boolean {
  const message = (err as { message?: unknown })?.message;
  return typeof message === "string" && message.includes("maxContentLength");
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------
/**
 * Fetch a date-ranged set of Plaid transactions as a read-only preview.
 *
 * Uses `/transactions/get` (never /transactions/sync), so the returned rows come
 * from the SAME provider source the Actual importer reads. That is the whole
 * point of the surface: if a row is absent here it is absent from the provider,
 * not a bug in our sync mapping - hence the `notice`.
 *
 * Throws a bounded `PlaidAdapterError` (never silently truncates) on:
 *  - total_transactions not a non-negative integer
 *  - no-progress pagination
 *  - page / record / cumulative-byte / deadline over-limit
 */
export async function previewTransactions(
  accessToken: string,
  options: PreviewTransactionsOptions,
  clientOptions?: PreviewClientOptions,
): Promise<{ data: PreviewTransactionData; requestId?: string }> {
  validateTransactionPreviewDates(options.startDate, options.endDate);

  const client = clientOf(clientOptions);

  const startMonotonic = performance.now();
  const limitMs = TRANSACTION_MAX_MS;
  const remainingBudget = (): number => limitMs - (performance.now() - startMonotonic);

  let offset = 0;
  let pages = 0;
  let total = 0;
  let totalBytes = 0;
  let lastRequestId: string | undefined;
  let reportedTotal: number | undefined;

  const transactions: PreviewTransaction[] = [];
  const accountsById = new Map<string, NormalizedAccountSummary>();
  let accounts: NormalizedAccountSummary[] = [];

  for (;;) {
    if (pages >= TRANSACTION_MAX_PAGES) {
      throw limitExceeded("Transactions exceeded the page cap");
    }
    if (remainingBudget() <= 0) {
      throw limitExceeded("Transactions exceeded the time budget");
    }

    const byteRemaining = TRANSACTION_MAX_BYTES - totalBytes;
    if (byteRemaining <= 0) {
      throw limitExceeded("Transactions exceeded the cumulative payload cap");
    }

    const remaining = remainingBudget();

    const reqOptions: { count: number; offset: number; account_ids?: string[] } = {
      count: TRANSACTION_PAGE_COUNT,
      offset,
    };
    if (options.accountIds && options.accountIds.length > 0) {
      reqOptions.account_ids = options.accountIds;
    }

    let res: Awaited<ReturnType<PlaidClient["transactionsGet"]>>;
    try {
      res = await withDeadline(
        async (signal) => {
          if (options.beforeRequest !== undefined) {
            await options.beforeRequest();
          }
          // The hook may have consumed the whole deadline, or the deadline timer
          // may already have fired while the hook was still running. In either case
          // the provider call must NOT be dispatched - throw the fixed safe error.
          if (signal.aborted || remainingBudget() <= 0) {
            throw limitExceeded("Transactions exceeded the time budget");
          }
          // Recompute the per-request timeout AFTER the hook so Axios never waits
          // longer than the remaining budget (the pre-hook value would be too big).
          const timeout = Math.max(1, Math.min(AXIOS_TIMEOUT_MS, remainingBudget()));
          return client.transactionsGet(
            {
              access_token: accessToken,
              start_date: options.startDate,
              end_date: options.endDate,
              options: reqOptions,
            },
            {
              timeout,
              maxContentLength: byteRemaining,
              responseType: "text",
              transformResponse: [],
              signal,
            },
          );
        },
        remaining,
        () => limitExceeded("Transactions exceeded the time budget"),
      );
    } catch (err) {
      if (remainingBudget() <= 0) {
        throw limitExceeded("Transactions exceeded the time budget");
      }
      if (isContentTooLarge(err)) {
        throw limitExceeded("Transactions exceeded the cumulative payload cap");
      }
      throw err;
    }

    pages += 1;

    const rawData: unknown = res.data;
    totalBytes += rawByteLength(rawData);
    if (totalBytes > TRANSACTION_MAX_BYTES) {
      throw limitExceeded("Transactions exceeded the cumulative payload cap");
    }

    const payload = parseResponseBody(rawData);
    lastRequestId = payload.request_id;

    const responseTotal = payload.total_transactions;
    if (!Number.isInteger(responseTotal) || responseTotal < 0) {
      throw invalidResponse("total_transactions was not a non-negative integer");
    }

    // The provider must report ONE consistent total across the whole preview. If it
    // changes between pages, that is an inconsistent result - not a signal to
    // re-target the goal and claim success silently.
    if (reportedTotal === undefined) {
      reportedTotal = responseTotal;
      total = responseTotal;
      if (total > TRANSACTION_MAX_RECORDS) {
        throw limitExceeded("Transactions exceeded the record cap");
      }
    } else if (responseTotal !== reportedTotal) {
      throw invalidResponse("total_transactions changed between pages");
    }

    for (const t of payload.transactions) {
      transactions.push(normalizePreviewTransaction(t));
    }
    // A page (or the accumulation) must never report more rows than the declared
    // total: that would be a provider inconsistency, not a reason to succeed.
    if (transactions.length > total) {
      throw invalidResponse("returned more transactions than total_transactions");
    }
    if (transactions.length > TRANSACTION_MAX_RECORDS) {
      throw limitExceeded("Transactions exceeded the record cap");
    }

    // Merge accounts by account_id across ALL pages, so an account that only
    // appears on a later page is never dropped by a "first non-empty page" rule.
    for (const a of payload.accounts) {
      const normalized = normalizeSummaryAccount(a);
      accountsById.set(normalized.account_id, normalized);
    }
    accounts = Array.from(accountsById.values());

    if (payload.transactions.length === 0 && offset < total) {
      throw noProgress();
    }

    // The deadline must cover even the final response, so re-check after the
    // page is processed and before deciding to stop.
    if (remainingBudget() <= 0) {
      throw limitExceeded("Transactions exceeded the time budget");
    }

    // Advance by the ACTUAL number of rows returned, never the requested count,
    // so a short or oversized page cannot create a gap in the offset.
    const nextOffset = offset + payload.transactions.length;
    if (nextOffset >= total) break;
    offset = nextOffset;
  }

  const data: PreviewTransactionData = {
    transactions,
    totalTransactions: total,
    accounts,
    source: "plaid_transactions_get",
    notice: "same_transactions_source_no_missing_row_guarantee",
  };
  return {
    data,
    ...(lastRequestId !== undefined ? { requestId: lastRequestId } : {}),
  };
}

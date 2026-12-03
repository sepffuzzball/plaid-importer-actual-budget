/**
 * Product service: the business logic behind the authenticated Plaid product
 * API. It is the single owner of the action ledger, policy gating, cost
 * confirmation, report persistence and the safe (sanitized) response shapes.
 *
 * Layering:
 *  - The service reads/writes ONLY through the hardened store (store.js) and the
 *    read-only helpers in db/queries.js. It never talks to the SDK directly
 *    except for `consent_check` (an explicit provider metadata `itemGet`) and
 *    never writes to Actual or moves cursors.
 *  - All provider work goes through the plaidApi adapter (and the read-only
 *    transactionPreview diagnostic). The adapter is injectable so the service is
 *    unit-testable without a live Plaid connection.
 *  - Every response shape is constructed here and is intentionally bounded:
 *    no plaintext/encrypted asset-report token, no access token, no raw error
 *    message, no config/request/headers.
 *
 * State-machine note: on successful provider work, a data read marks the
 * attempt `ready`, an async refresh marks it `requested` (provider accepted but
 * not fetched), a timeout on a PAID request marks it `unconfirmed` (never
 * auto-retried), and every other failure marks it `failed` (re-runnable).
 */
import { decrypt } from "../crypto/tokens.js";
import { plaidAccounts, plaidItems } from "../db/queries.js";
import { safePlaidError } from "../plaid/errors.js";
import { plaid } from "../plaid/client.js";
import { isSyncRunning } from "../sync/run.js";
import {
  PRODUCT_CATALOG,
  PRODUCT_IDS,
  type CoreProduct,
  type ProductFlags,
  type ProductId,
} from "./catalog.js";
import { isValidFlags } from "./policy.js";
import {
  assetReports,
  isProductAction,
  itemProductPolicies,
  productActionAttempts,
  productSettings,
  ACTION_RUNNING_EXPIRY_MS,
  PRODUCT_ACTIONS,
  type ActionAttempt,
  type AssetReportDto,
  type ProductAction,
} from "./store.js";
import * as api from "./plaidApi.js";
import {
  previewTransactions,
  type PreviewTransactionData,
} from "./transactionPreview.js";

const DAY_MS = 86_400_000;

// ── Adapter surface ────────────────────────────────────────────────────────
//
// The plaidApi asset-report create/refresh handle is being converted to a
// class exposing `getToken()` (never return the handle blindly; only explicit
// DTOs escape). The type below accepts either the in-flight convenience `token`
// field or the final `getToken()` method so the service keeps working across
// that adapter landing without leaking the token.
export type AssetReportHandleLike = {
  reportId: string;
  requestId?: string;
  getToken?: () => string;
  token?: string;
};

export type ProductAdapter = {
  fetchLiabilities: (
    accessToken: string,
    accountIds?: string[],
  ) => Promise<{ data: api.NormalizedLiabilities; requestId?: string }>;
  fetchBalances: (
    accessToken: string,
    accountIds?: string[],
  ) => Promise<{ data: { accounts: api.NormalizedAccountSummary[] }; requestId?: string }>;
  fetchRecurring: (
    accessToken: string,
    accountIds?: string[],
  ) => Promise<{ data: api.NormalizedRecurring; requestId?: string }>;
  fetchHoldings: (
    accessToken: string,
    accountIds?: string[],
  ) => Promise<{ data: api.NormalizedHoldings; requestId?: string }>;
  fetchInvestmentTransactions: (
    accessToken: string,
    opts: {
      startDate: string;
      endDate: string;
      accountIds?: string[];
      beforeRequest?: () => Promise<void> | void;
    },
  ) => Promise<{ data: api.NormalizedInvestmentTransactions; requestId?: string }>;
  listStatements: (
    accessToken: string,
  ) => Promise<{ data: api.NormalizedStatements; requestId?: string }>;
  downloadStatement: (
    accessToken: string,
    statementId: string,
  ) => Promise<{ buffer: Buffer; requestId?: string }>;
  refreshStatements: (
    accessToken: string,
    startDate: string,
    endDate: string,
  ) => Promise<{ requestId?: string }>;
  refreshTransactions: (
    accessToken: string,
  ) => Promise<{ requestId?: string }>;
  refreshInvestments: (
    accessToken: string,
  ) => Promise<{ requestId?: string }>;
  createAssetReport: (
    accessToken: string,
    daysRequested: number,
  ) => Promise<AssetReportHandleLike>;
  getAssetReport: (
    reportToken: string,
  ) => Promise<{ data: api.NormalizedAssetReport; requestId?: string }>;
  downloadAssetReport: (
    reportToken: string,
  ) => Promise<{ buffer: Buffer; requestId?: string }>;
  refreshAssetReport: (
    reportToken: string,
    daysRequested: number,
  ) => Promise<AssetReportHandleLike>;
  removeAssetReport: typeof api.removeAssetReport;
  previewTransactions: (
    accessToken: string,
    opts: {
      startDate: string;
      endDate: string;
      accountIds?: string[];
      beforeRequest?: () => Promise<void> | void;
    },
  ) => Promise<{ data: PreviewTransactionData; requestId?: string }>;
};

export const defaultAdapter: ProductAdapter = {
  fetchLiabilities: api.fetchLiabilities,
  fetchBalances: api.fetchBalances,
  fetchRecurring: api.fetchRecurring,
  fetchHoldings: api.fetchHoldings,
  fetchInvestmentTransactions: api.fetchInvestmentTransactions,
  listStatements: api.listStatements,
  downloadStatement: api.downloadStatement,
  refreshStatements: api.refreshStatements,
  refreshTransactions: api.refreshTransactions,
  refreshInvestments: api.refreshInvestments,
  createAssetReport: api.createAssetReport as (
    accessToken: string,
    daysRequested: number,
  ) => Promise<AssetReportHandleLike>,
  getAssetReport: api.getAssetReport,
  downloadAssetReport: api.downloadAssetReport,
  refreshAssetReport: api.refreshAssetReport as (
    reportToken: string,
    daysRequested: number,
  ) => Promise<AssetReportHandleLike>,
  removeAssetReport: api.removeAssetReport,
  previewTransactions,
};

// ── Typed service errors ───────────────────────────────────────────────────

export class ProductServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly requestId?: string;
  readonly hint?: string;
  readonly retryAfter?: number;

  constructor(
    statusCode: number,
    code: string,
    opts?: { requestId?: string; hint?: string; retryAfter?: number },
  ) {
    super(code);
    this.name = "ProductServiceError";
    this.statusCode = statusCode;
    this.code = code;
    if (opts?.requestId !== undefined) this.requestId = opts.requestId;
    if (opts?.hint !== undefined) this.hint = opts.hint;
    if (opts?.retryAfter !== undefined) this.retryAfter = opts.retryAfter;
  }
}

// ── Shape constants ────────────────────────────────────────────────────────

/** Effective-flag product gate per action. `null` means no gate (cleanup / metadata). */
const ACTION_FLAG: Record<ProductAction, ProductId | null> = {
  transactions_sync: null,
  transactions_preview: "transactions",
  liabilities_get: "liabilities",
  balance_get: "balance",
  recurring_get: "recurring_transactions",
  investments_holdings_get: "investments",
  investments_transactions_get: "investments",
  transactions_refresh: "transactions_refresh",
  investments_refresh: "investments_refresh",
  statements_list: "statements",
  statements_refresh: "statements",
  statements_download: "statements",
  assets_create: "assets",
  assets_check: "assets",
  assets_download: "assets",
  assets_refresh: "assets",
  assets_remove: null,
  consent_check: null,
};

/** Cleanup actions may pass the uncertain barrier and run even when assets are off. */
const CLEANUP_ACTIONS: ReadonlySet<ProductAction> = new Set(["assets_remove"]);

/**
 * Every action that may create billable provider data requires an explicit
 * `confirmCost: true`. `transactions_sync` is a no-op stub and `consent_check`
 * is metadata-only, so neither is a cost-affirming call.
 */
const CONFIRM_COST_ACTIONS: ReadonlySet<ProductAction> = new Set([
  "transactions_preview",
  "liabilities_get",
  "balance_get",
  "recurring_get",
  "investments_holdings_get",
  "investments_transactions_get",
  "transactions_refresh",
  "investments_refresh",
  "statements_list",
  "statements_refresh",
  "statements_download",
  "assets_create",
  "assets_check",
  "assets_download",
  "assets_refresh",
  "assets_remove",
]);

/**
 * Actions that operate on a per-account scope and therefore ACCEPT a nonempty
 * `accountIds` filter. Every other action rejects `accountIds` outright because
 * it has no per-account meaning (refresh / statements / assets / consent).
 */
const ACCOUNT_SCOPED_ACTIONS: ReadonlySet<ProductAction> = new Set([
  "liabilities_get",
  "balance_get",
  "recurring_get",
  "investments_holdings_get",
  "investments_transactions_get",
  "transactions_preview",
]);

const PDF_FILENAMES = {
  statements_download: "statement.pdf",
  assets_download: "asset-report.pdf",
};

// ── Validation helpers ─────────────────────────────────────────────────────

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDate(value: string): { ok: boolean; ts: number } {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return { ok: false, ts: 0 };
  const [yearStr, monthStr, dayStr] = value.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const ts = Date.UTC(year, month - 1, day);
  const dt = new Date(ts);
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return { ok: false, ts: 0 };
  }
  return { ok: true, ts };
}

function localTodayIso(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function validateRange(
  startDate: unknown,
  endDate: unknown,
  maxDays: number,
  noFuture: boolean,
): string | null {
  if (typeof startDate !== "string" || typeof endDate !== "string") {
    return "startDate and endDate are required";
  }
  const start = parseIsoDate(startDate);
  const end = parseIsoDate(endDate);
  if (!start.ok || !end.ok) return "dates must be ISO YYYY-MM-DD";
  if (start.ts > end.ts) return "startDate must not be after endDate";
  if ((end.ts - start.ts) / DAY_MS > maxDays) return `date range exceeds ${maxDays} days`;
  if (noFuture && endDate > localTodayIso()) return "endDate is in the future";
  return null;
}

// ── Calendar-month range validation ─────────────────────────────────────────
//
// The statements refresh window is bounded to 24 CALENDAR months, not 730 days.
// Calendar arithmetic must be done on the real YYYY-MM-DD so a leap year or a
// short month never silently widens or narrows the window.

function parseCalendarDate(value: string): { y: number; m: number; d: number } | null {
  if (!ISO_DATE.test(value)) return null;
  const parts = value.split("-");
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  return { y, m, d };
}

function addCalendarMonths(
  base: { y: number; m: number; d: number },
  months: number,
): { y: number; m: number; d: number } {
  const total = base.y * 12 + (base.m - 1) + months;
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  // Clamp the day so a short/long month never rolls over into the next month.
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { y, m, d: Math.min(base.d, lastDay) };
}

function calendarTs(cal: { y: number; m: number; d: number }): number {
  return Date.UTC(cal.y, cal.m - 1, cal.d);
}

function calendarRangeTooWide(startIso: string, endIso: string, maxMonths: number): boolean {
  const start = parseCalendarDate(startIso);
  const end = parseCalendarDate(endIso);
  if (start === null || end === null) return false;
  const limit = addCalendarMonths(start, maxMonths);
  return calendarTs(end) > calendarTs(limit);
}

function validateStatementsRange(startDate: unknown, endDate: unknown): string | null {
  if (typeof startDate !== "string" || typeof endDate !== "string") {
    return "startDate and endDate are required";
  }
  const start = parseIsoDate(startDate);
  const end = parseIsoDate(endDate);
  if (!start.ok || !end.ok) return "dates must be ISO YYYY-MM-DD";
  if (start.ts > end.ts) return "startDate must not be after endDate";
  if (calendarRangeTooWide(startDate, endDate, 24)) {
    return "date range exceeds 24 calendar months";
  }
  if (endDate > localTodayIso()) return "endDate is in the future";
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ── Parsed action body ─────────────────────────────────────────────────────

export type ParsedActionBody = {
  confirmCost?: boolean;
  accountIds?: string[];
  startDate?: string;
  endDate?: string;
  statementId?: string;
  reportId?: string;
  daysRequested?: number;
};

/**
 * Validate the per-action body. Strict in the sense that only action-relevant
 * fields are accepted; unknown keys are ignored. Returns a typed error message
 * on failure, otherwise the parsed (bounded) body.
 */
export function parseActionBody(
  action: ProductAction,
  raw: unknown,
): { ok: true; body: ParsedActionBody } | { ok: false; error: string } {
  const input = raw === undefined ? {} : raw;
  if (!isPlainObject(input)) return { ok: false, error: "body must be a JSON object" };

  const out: ParsedActionBody = {};

  if (CONFIRM_COST_ACTIONS.has(action)) {
    if (input.confirmCost !== true) return { ok: false, error: "confirmCost must be true" };
    out.confirmCost = true;
  }

  // Shared/optional fields.
  if (input.accountIds !== undefined) {
    if (
      !Array.isArray(input.accountIds) ||
      !input.accountIds.every((v) => typeof v === "string" && v.length > 0)
    ) {
      return { ok: false, error: "accountIds must be an array of strings" };
    }
    out.accountIds = input.accountIds as string[];
  }

  const datesRequired =
    action === "transactions_preview" ||
    action === "investments_transactions_get" ||
    action === "statements_refresh";

  if (datesRequired) {
    if (typeof input.startDate !== "string" || typeof input.endDate !== "string") {
      return { ok: false, error: "startDate and endDate are required" };
    }
    out.startDate = input.startDate;
    out.endDate = input.endDate;
  }

  switch (action) {
    case "transactions_preview":
    case "investments_transactions_get": {
      // Both are diagnostic date-ranged reads: a hard 365-day window and no
      // future endpoint (the preview never runs ahead of "today").
      const err = validateRange(out.startDate, out.endDate, 365, true);
      if (err) return { ok: false, error: err };
      break;
    }
    case "statements_refresh": {
      // 24 CALENDAR months (never 730 flat days).
      const err = validateStatementsRange(out.startDate, out.endDate);
      if (err) return { ok: false, error: err };
      break;
    }
    case "statements_download": {
      if (typeof input.statementId !== "string" || input.statementId.length === 0) {
        return { ok: false, error: "statementId is required" };
      }
      out.statementId = input.statementId;
      break;
    }
    case "assets_create":
    case "assets_refresh": {
      if (input.daysRequested !== undefined) {
        if (
          typeof input.daysRequested !== "number" ||
          !Number.isInteger(input.daysRequested) ||
          input.daysRequested < 1 ||
          input.daysRequested > 60
        ) {
          return { ok: false, error: "daysRequested must be an integer in 1..60" };
        }
      }
      out.daysRequested = input.daysRequested as number;
      if (action === "assets_refresh") {
        if (typeof input.reportId !== "string" || input.reportId.length === 0) {
          return { ok: false, error: "reportId is required" };
        }
        out.reportId = input.reportId;
      }
      break;
    }
    case "assets_check":
    case "assets_download":
    case "assets_remove": {
      if (typeof input.reportId !== "string" || input.reportId.length === 0) {
        return { ok: false, error: "reportId is required" };
      }
      out.reportId = input.reportId;
      break;
    }
  }

  return { ok: true, body: out };
}

// ── Config view ────────────────────────────────────────────────────────────

export type ConfigView = {
  catalog: (typeof PRODUCT_CATALOG)[ProductId][];
  globalEnabled: ProductFlags;
  billingWarning: string;
  actions: readonly ProductAction[];
};

function billingWarningFor(global: ProductFlags): string {
  const parts: string[] = [];
  for (const id of PRODUCT_IDS) {
    if (!global[id]) continue;
    const warning = PRODUCT_CATALOG[id].costWarning;
    if (warning !== undefined) parts.push(warning);
  }
  return parts.join(" ");
}

// ── Item view ──────────────────────────────────────────────────────────────

export type ItemView = {
  itemId: string;
  primaryProduct: CoreProduct | null;
  enabled: ProductFlags;
  effective: ProductFlags;
  reports: AssetReportDto[];
  attempts: ActionAttempt[];
};

function resolveOwnedItem(itemId: string, ownerUserId: number) {
  const item = plaidItems.getOwned(itemId, ownerUserId);
  if (item === undefined) {
    throw new ProductServiceError(404, "item_not_found");
  }
  return item;
}

function activeAccountIds(itemId: string): Set<string> {
  return new Set(
    plaidAccounts
      .listByItem(itemId)
      .filter((a) => a.access_status === "active")
      .map((a) => a.plaid_account_id),
  );
}

// ── Result-side account filtering ────────────────────────────────────────────
//
// The provider may ignore our `account_ids` filter (or an account may have
// become deselected/inactive/was never on this item since the call started). To
// guarantee the response never leaks a deselected, inactive or foreign account,
// we ALWAYS filter the normalized returned rows to the eligible set, not just
// the outbound request. Securities are cross-referenced: once holdings / txns
// are narrowed, only securities they still reference are kept.

/** Filter rows that carry an `account_id` (which may be null); missing arrays are empty. */
function filterRows<T extends { account_id: string | null }>(
  rows: readonly T[] | undefined,
  allowed: ReadonlySet<string>,
): T[] {
  return (rows ?? []).filter((r) => r.account_id !== null && allowed.has(r.account_id));
}

/** Keep only securities referenced by the surviving rows. */
function filterSecurities(
  securities: readonly api.NormalizedSecurity[] | undefined,
  securityIds: ReadonlySet<string>,
): api.NormalizedSecurity[] {
  return (securities ?? []).filter((s) => securityIds.has(s.security_id));
}

function referencedSecurityIds(rows: readonly { security_id: string | null }[]): Set<string> {
  const ids = new Set<string>();
  for (const r of rows) {
    if (r.security_id !== null) ids.add(r.security_id);
  }
  return ids;
}

function filterLiabilities(
  data: api.NormalizedLiabilities,
  eligible: ReadonlySet<string>,
): api.NormalizedLiabilities {
  return {
    accounts: filterRows(data.accounts, eligible),
    liabilities: {
      credit:
        data.liabilities.credit === null
          ? null
          : filterRows(data.liabilities.credit, eligible),
      mortgage:
        data.liabilities.mortgage === null
          ? null
          : filterRows(data.liabilities.mortgage, eligible),
      student:
        data.liabilities.student === null
          ? null
          : filterRows(data.liabilities.student, eligible),
    },
  };
}

function filterHoldings(
  data: api.NormalizedHoldings,
  eligible: ReadonlySet<string>,
): api.NormalizedHoldings {
  const holdings = filterRows(data.holdings, eligible);
  const securities = filterSecurities(data.securities, referencedSecurityIds(holdings));
  return {
    accounts: filterRows(data.accounts, eligible),
    holdings,
    securities,
  };
}

function filterInvestmentTransactions(
  data: api.NormalizedInvestmentTransactions,
  eligible: ReadonlySet<string>,
): api.NormalizedInvestmentTransactions {
  const txns = filterRows(data.investment_transactions, eligible);
  const securities = filterSecurities(data.securities, referencedSecurityIds(txns));
  return {
    accounts: filterRows(data.accounts, eligible),
    investment_transactions: txns,
    securities,
  };
}

function filterRecurring(
  data: api.NormalizedRecurring,
  eligible: ReadonlySet<string>,
): api.NormalizedRecurring {
  return {
    inflow_streams: filterRows(data.inflow_streams, eligible),
    outflow_streams: filterRows(data.outflow_streams, eligible),
  };
}

function filterPreview(
  data: PreviewTransactionData,
  eligible: ReadonlySet<string>,
): PreviewTransactionData {
  return {
    ...data,
    transactions: filterRows(data.transactions, eligible),
    accounts: filterRows(data.accounts, eligible),
  };
}

// ── Provider error classification ──────────────────────────────────────────

const ENTITLEMENT_CODES: ReadonlySet<string> = new Set(["PRODUCT_NOT_FOUND", "INVALID_PRODUCT"]);
const INSTITUTION_CODES: ReadonlySet<string> = new Set(["ITEM_LOGIN_REQUIRED", "ITEM_NOT_FOUND"]);

const ENTITLEMENT_HINT =
  "This institution may not support this product for this connection; re-link the account or contact the bank.";
const INSTITUTION_HINT = "Sign in again to this institution to refresh your data.";

function isTimeoutError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (code === "ECONNABORTED" || code === "ETIMEDOUT") return true;
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string" && /timeout|ETIMEDOUT|ECONNABORTED/i.test(message)) return true;
  }
  return false;
}

/**
 * True for transport-level failures that mean "the request may have been sent
 * but we cannot know the outcome": timeouts, connection resets, broken pipes,
 * generic network errors, and aborts. These are never a definitive failure, so
 * a paid action becomes `unconfirmed`.
 */
function isAmbiguousNetworkError(err: unknown): boolean {
  if (isTimeoutError(err)) return true;
  if (err && typeof err === "object") {
    const e = err as { code?: unknown; name?: unknown };
    const code = typeof e.code === "string" ? e.code : "";
    const name = typeof e.name === "string" ? e.name : "";
    if (code === "ECONNRESET" || code === "EPIPE" || code === "ERR_NETWORK") return true;
    if (name === "AbortError" || name === "CanceledError" || code === "ABORT_ERR") return true;
  }
  return false;
}

function providerStatus(err: unknown): number | undefined {
  if (err && typeof err === "object") {
    const response = (err as { response?: { status?: unknown } }).response;
    const status = response?.status;
    if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
      return status;
    }
  }
  return undefined;
}

function retryAfterFromError(err: unknown): number | undefined {
  if (err && typeof err === "object") {
    const response = (err as { response?: { headers?: Record<string, unknown> } }).response;
    const retry = response?.headers?.["retry-after"];
    if (typeof retry === "string" && /^\d+$/.test(retry)) return Number(retry);
    if (typeof retry === "number" && Number.isFinite(retry) && retry > 0) return Math.ceil(retry);
  }
  return undefined;
}

function plaidCodeOf(err: unknown): string | undefined {
  return safePlaidError(err).code;
}

// ── Report DTO helpers ─────────────────────────────────────────────────────

function resolveOwnedReport(
  reportId: string,
  itemId: string,
  ownerUserId: number,
): AssetReportDto {
  const report = assetReports.getOwned(reportId, ownerUserId);
  if (report === undefined) throw new ProductServiceError(404, "report_not_found");
  if (report.itemId !== itemId) {
    throw new ProductServiceError(400, "report_item_mismatch");
  }
  return report;
}

function handleToken(handle: AssetReportHandleLike): string {
  if (typeof handle.getToken === "function") return handle.getToken();
  if (typeof handle.token === "string") return handle.token;
  throw new ProductServiceError(500, "asset_report_handle_missing_token");
}

// ── Action result shapes ───────────────────────────────────────────────────

export type RunActionResult = {
  statusCode: number;
  body: Record<string, unknown> | undefined;
  pdf?: Buffer;
  pdfFilename?: string | undefined;
  retryAfter?: number | undefined;
};

function errorResult(
  statusCode: number,
  code: string,
  extra?: Record<string, unknown>,
): RunActionResult {
  const body: Record<string, unknown> = { error: code };
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) body[k] = v;
    }
  }
  return { statusCode, body };
}

function okJsonResult(
  action: ProductAction,
  state: "ready" | "requested" | "unconfirmed",
  data: unknown,
  opts?: {
    statusCode?: number;
    requestId?: string | undefined;
    fetchedAt?: number;
    attemptId?: string | undefined;
  },
): RunActionResult {
  const fetchedAt = opts?.fetchedAt ?? Date.now();
  const body: Record<string, unknown> = { ok: true, action, state, data, fetchedAt };
  if (opts?.requestId !== undefined) body.requestId = opts.requestId;
  if (opts?.attemptId !== undefined) body.attemptId = opts.attemptId;
  return { statusCode: opts?.statusCode ?? 200, body };
}

// ── Service ────────────────────────────────────────────────────────────────

export interface ProductService {
  getConfig(): ConfigView;
  updateConfig(flags: ProductFlags): ConfigView;
  getItemView(itemId: string, ownerUserId: number): ItemView;
  updateItemPolicy(itemId: string, ownerUserId: number, enabled: ProductFlags): ItemView;
  runAction(
    rawAction: string,
    itemId: string,
    ownerUserId: number,
    body: unknown,
  ): Promise<RunActionResult>;
  acknowledgeAttempt(
    attemptId: string,
    itemId: string,
    ownerUserId: number,
    body: unknown,
  ): { acknowledged: boolean };
}

export function createProductService(adapter: ProductAdapter = defaultAdapter): ProductService {
  function runAction(
    rawAction: string,
    itemId: string,
    ownerUserId: number,
    body: unknown,
  ): Promise<RunActionResult> {
    return runActionInner(adapter, rawAction, itemId, ownerUserId, body);
  }

  return {
    getConfig(): ConfigView {
      const global = productSettings.getGlobal();
      return {
        catalog: PRODUCT_IDS.map((id) => PRODUCT_CATALOG[id]),
        globalEnabled: global,
        billingWarning: billingWarningFor(global),
        actions: PRODUCT_ACTIONS,
      };
    },

    updateConfig(flags: ProductFlags): ConfigView {
      if (!isValidFlags(flags)) {
        throw new ProductServiceError(400, "invalid_product_flags");
      }
      if (isSyncRunning()) throw new ProductServiceError(409, "product_policy_busy");
      if (productActionAttempts.hasRunningActions()) {
        throw new ProductServiceError(409, "product_policy_busy");
      }
      productSettings.setGlobal(flags);
      return this.getConfig();
    },

    getItemView(itemId: string, ownerUserId: number): ItemView {
      resolveOwnedItem(itemId, ownerUserId);
      const policy = itemProductPolicies.get(itemId);
      return {
        itemId,
        primaryProduct: policy.primaryProduct,
        enabled: policy.enabled,
        effective: itemProductPolicies.effectiveProducts(itemId),
        reports: assetReports.listByOwnedItem(ownerUserId, itemId),
        attempts: productActionAttempts.list(itemId, ownerUserId),
      };
    },

    updateItemPolicy(itemId: string, ownerUserId: number, enabled: ProductFlags): ItemView {
      if (!isValidFlags(enabled)) {
        throw new ProductServiceError(400, "invalid_product_flags");
      }
      const item = resolveOwnedItem(itemId, ownerUserId);
      if (item.status === "removed") throw new ProductServiceError(409, "item_removed");
      if (isSyncRunning()) throw new ProductServiceError(409, "product_policy_busy");
      if (productActionAttempts.hasRunningActions()) {
        throw new ProductServiceError(409, "product_policy_busy");
      }
      const existing = itemProductPolicies.get(itemId);
      itemProductPolicies.set(itemId, {
        primaryProduct: existing.primaryProduct,
        enabled,
        ownerUserId,
      });
      return this.getItemView(itemId, ownerUserId);
    },

    runAction,

    acknowledgeAttempt(
      attemptId: string,
      itemId: string,
      ownerUserId: number,
      body: unknown,
    ): { acknowledged: boolean } {
      if (!isPlainObject(body) || body.confirmCost !== true) {
        throw new ProductServiceError(400, "confirm_cost_required");
      }
      const attempt = productActionAttempts.get(attemptId, ownerUserId);
      if (attempt === undefined) throw new ProductServiceError(404, "attempt_not_found");
      if (attempt.itemId !== itemId) {
        throw new ProductServiceError(400, "attempt_item_mismatch");
      }
      const acknowledged = productActionAttempts.acknowledgeUnconfirmed(attemptId, ownerUserId);
      return { acknowledged };
    },
  };
}

export const productService = createProductService();

// ── Action executor ────────────────────────────────────────────────────────

async function runActionInner(
  adapter: ProductAdapter,
  rawAction: string,
  itemId: string,
  ownerUserId: number,
  body: unknown,
): Promise<RunActionResult> {
  if (!isProductAction(rawAction)) return errorResult(400, "invalid_action");
  const action = rawAction;

  // Item ownership / eligibility.
  const item = resolveOwnedItem(itemId, ownerUserId);
  if (item.status === "removed" && action !== "assets_remove") {
    return errorResult(409, "item_removed");
  }

  // The /sync stub: never duplicate the real sync logic, just tell the UI to
  // use the existing connection sync endpoint.
  if (action === "transactions_sync") {
    return errorResult(400, "use_transaction_sync", { link: "/sync", action });
  }

  // Effective-flag gate (never a provider call when disabled).
  const gateProduct = ACTION_FLAG[action];
  if (gateProduct !== null) {
    const effective = itemProductPolicies.effectiveProducts(itemId);
    if (!effective[gateProduct]) return errorResult(403, "product_disabled");
  }

  // Cost confirmation + per-action body validation BEFORE any provider call.
  const parsed = parseActionBody(action, body);
  if (!parsed.ok) return errorResult(400, "invalid_request", { detail: parsed.error });

  // Reject accountIds on actions that ignore them, and enforce a nonempty,
  // owned, ACTIVE account list BEFORE any reservation or upstream call.
  if (parsed.body.accountIds !== undefined) {
    if (!ACCOUNT_SCOPED_ACTIONS.has(action)) {
      return errorResult(400, "invalid_request", {
        detail: `accountIds is not supported for ${action}`,
      });
    }
    if (parsed.body.accountIds.length === 0) {
      return errorResult(400, "invalid_request", {
        detail: "accountIds must contain at least one account",
      });
    }
    const owned = activeAccountIds(itemId);
    const bad = parsed.body.accountIds.filter((id) => !owned.has(id));
    if (bad.length > 0) return errorResult(400, "invalid_account_ids", { accountIds: bad });
  }

  // The exact account scope applied to a paid read. When the caller omits
  // accountIds the effective set defaults to ALL active owned accounts, so the
  // returned rows never include a deselected/inactive/foreign account the
  // provider happened to return.
  let eligible: ReadonlySet<string> | undefined;
  if (ACCOUNT_SCOPED_ACTIONS.has(action)) {
    const active = activeAccountIds(itemId);
    eligible = new Set<string>(parsed.body.accountIds ?? [...active]);
    if (eligible.size === 0) {
      return errorResult(400, "invalid_request", { detail: "item has no active accounts" });
    }
  }

  // Reserve the shared per-item action slot (mutex / cooldown) BEFORE upstream.
  const reserved = productActionAttempts.reserveAction({
    itemId,
    action,
    ownerUserId,
  });
  if (!reserved.ok) {
    const retryAfter = reserved.retryAfter > 0 ? reserved.retryAfter : undefined;
    switch (reserved.code) {
      case "busy":
        return errorResult(429, "product_action_busy", { retryAfter });
      case "rate_limited":
        return { statusCode: 429, body: { error: "rate_limited" }, retryAfter };
      case "unconfirmed_action":
        return errorResult(409, "unconfirmed_action");
      case "invalid_action":
        return errorResult(400, "invalid_action");
    }
  }
  const attempt = reserved.attempt;

  const ctx = { dispatched: false };

  try {
    const accessToken = decrypt(item.access_token_enc);
    const result = await executeProviderCall(
      adapter,
      action,
      itemId,
      ownerUserId,
      parsed.body,
      accessToken,
      attempt.requestId ?? null,
      eligible,
      ctx,
    );
    // Success: finalize state then return.
    if (result.state === "ready" || result.state === "requested" || result.state === "unconfirmed") {
      productActionAttempts.setState(attempt.id, ownerUserId, result.state, {
        requestId: result.requestId ?? null,
      });
    }
    return result.http;
  } catch (err) {
    // Typed service-level error (item/report not found, statement not found,
    // report token missing, disabled mid-pagination) - honor its status. The
    // reserved running attempt is deterministic here (no uncertain provider
    // data), so it is finalized as failed and never left as a leaked lease
    // blocking the per-item lock or a later policy edit.
    if (err instanceof ProductServiceError) {
      productActionAttempts.setState(attempt.id, ownerUserId, "failed");
      return errorResult(err.statusCode, err.code, {
        ...(err.requestId !== undefined ? { requestId: err.requestId } : {}),
        ...(err.hint !== undefined ? { hint: err.hint } : {}),
      });
    }

    // Asset-report persist failure (remote created but local row insert failed):
    // fixed 503, attempt unconfirmed only when the remote cleanup also failed.
    if (err instanceof PersistFailureError) {
      productActionAttempts.setState(attempt.id, ownerUserId, err.unconfirmed ? "unconfirmed" : "failed");
      return errorResult(503, "asset_report_persist_failed", { requestId: err.requestId });
    }

    const status = providerStatus(err);
    const code = plaidCodeOf(err) ?? "";

    // Recognized Plaid error codes carry a definitive provider answer; honor it
    // regardless of the HTTP status they happen to ride on.
    if (code === "PRODUCT_NOT_READY") {
      // The provider accepted the request but has no data yet: report the
      // provider's own "pending" state, never a false ready. The attempt is a
      // requested (accepted) record, not a live running lease and not a failure.
      productActionAttempts.setState(attempt.id, ownerUserId, "requested");
      return okJsonResult(action, "requested", null, {
        statusCode: 202,
        requestId: safeRequestId(err),
        attemptId: attempt.id,
      });
    }
    if (code === "PRODUCT_NOT_SUPPORTED" || code === "PRODUCTS_NOT_SUPPORTED") {
      productActionAttempts.setState(attempt.id, ownerUserId, "failed");
      return errorResult(422, "product_not_supported", { code });
    }
    if (ENTITLEMENT_CODES.has(code)) {
      productActionAttempts.setState(attempt.id, ownerUserId, "failed");
      return errorResult(403, "product_unavailable", { code, hint: ENTITLEMENT_HINT });
    }
    if (INSTITUTION_CODES.has(code)) {
      productActionAttempts.setState(attempt.id, ownerUserId, "failed");
      return errorResult(422, "institution_unavailable", { code, hint: INSTITUTION_HINT });
    }

    if (status === 429) {
      productActionAttempts.setState(attempt.id, ownerUserId, "failed");
      const retryAfter = retryAfterFromError(err);
      return { statusCode: 429, body: { error: "rate_limited" }, retryAfter };
    }

    // Deterministic local failure and the SDK was never dispatched (e.g. access
    // token decrypt failed): there is no uncertain charge, so the attempt is
    // safely failed.
    if (!ctx.dispatched) {
      productActionAttempts.setState(attempt.id, ownerUserId, "failed");
      return errorResult(502, "upstream_error", {
        code: code || undefined,
        requestId: safeRequestId(err),
      });
    }

    // After dispatch, an ambiguous transport failure (timeout / reset / abort /
    // network) or an ambiguous 5xx means the provider may have charged us and
    // the outcome is unknowable. Mark the attempt `unconfirmed` (never
    // auto-retried) and surface the attempt id so the UI can ask the owner to
    // acknowledge rather than blindly retrying.
    if (isAmbiguousNetworkError(err) || (typeof status === "number" && status >= 500)) {
      productActionAttempts.setState(attempt.id, ownerUserId, "unconfirmed");
      return okJsonResult(action, "unconfirmed", null, {
        requestId: safeRequestId(err),
        attemptId: attempt.id,
      });
    }

    // Definitive provider answer (4xx validation/entitlement, or an unknown but
    // non-ambiguous failure): safe to fail.
    productActionAttempts.setState(attempt.id, ownerUserId, "failed");
    return errorResult(502, "upstream_error", {
      code: code || undefined,
      requestId: safeRequestId(err),
    });
  }
}

function safeRequestId(err: unknown): string | undefined {
  return safePlaidError(err).requestId;
}

type ProviderOutcome = {
  state: "ready" | "requested" | "unconfirmed";
  requestId?: string | null;
  http: RunActionResult;
};

async function executeProviderCall(
  adapter: ProductAdapter,
  action: ProductAction,
  itemId: string,
  ownerUserId: number,
  parsed: ParsedActionBody,
  accessToken: string,
  currentRequestId: string | null,
  eligible: ReadonlySet<string> | undefined,
  ctx: { dispatched: boolean },
): Promise<ProviderOutcome> {
  // Entering here means we are on the provider path. Once we begin an awaited
  // SDK call the request is in flight and the outcome may be uncertain. (The
  // only pre-dispatch failure is access-token decryption in the caller.)
  ctx.dispatched = true;
  switch (action) {
    case "transactions_preview": {
      const res = await adapter.previewTransactions(accessToken, {
        startDate: parsed.startDate!,
        endDate: parsed.endDate!,
        ...(parsed.accountIds !== undefined ? { accountIds: parsed.accountIds } : {}),
        beforeRequest: () => {
          if (!itemProductPolicies.effectiveProducts(itemId).transactions) {
            throw new ProductServiceError(403, "product_disabled");
          }
        },
      });
      const data = eligible === undefined ? res.data : filterPreview(res.data, eligible);
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "ready", data, { requestId: res.requestId }),
      };
    }

    case "liabilities_get": {
      const res = await adapter.fetchLiabilities(accessToken, parsed.accountIds);
      const data = eligible === undefined ? res.data : filterLiabilities(res.data, eligible);
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "ready", data, { requestId: res.requestId }),
      };
    }

    case "balance_get": {
      const res = await adapter.fetchBalances(accessToken, parsed.accountIds);
      const accounts =
        eligible === undefined ? res.data.accounts : filterRows(res.data.accounts, eligible);
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "ready", { accounts }, { requestId: res.requestId }),
      };
    }

    case "recurring_get": {
      const res = await adapter.fetchRecurring(accessToken, parsed.accountIds);
      const data = eligible === undefined ? res.data : filterRecurring(res.data, eligible);
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "ready", data, { requestId: res.requestId }),
      };
    }

    case "investments_holdings_get": {
      const res = await adapter.fetchHoldings(accessToken, parsed.accountIds);
      const data = eligible === undefined ? res.data : filterHoldings(res.data, eligible);
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "ready", data, { requestId: res.requestId }),
      };
    }

    case "investments_transactions_get": {
      const res = await adapter.fetchInvestmentTransactions(accessToken, {
        startDate: parsed.startDate!,
        endDate: parsed.endDate!,
        ...(parsed.accountIds !== undefined ? { accountIds: parsed.accountIds } : {}),
        beforeRequest: () => {
          if (!itemProductPolicies.effectiveProducts(itemId).investments) {
            throw new ProductServiceError(403, "product_disabled");
          }
        },
      });
      const data =
        eligible === undefined ? res.data : filterInvestmentTransactions(res.data, eligible);
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "ready", data, { requestId: res.requestId }),
      };
    }

    case "transactions_refresh": {
      const res = await adapter.refreshTransactions(accessToken);
      return {
        state: "requested",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "requested", {}, { requestId: res.requestId }),
      };
    }

    case "investments_refresh": {
      const res = await adapter.refreshInvestments(accessToken);
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "ready", { dataRetrieved: false }, { requestId: res.requestId }),
      };
    }

    case "statements_list": {
      const res = await adapter.listStatements(accessToken);
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "ready", res.data, { requestId: res.requestId }),
      };
    }

    case "statements_refresh": {
      const res = await adapter.refreshStatements(accessToken, parsed.startDate!, parsed.endDate!);
      return {
        state: "requested",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "requested", {}, { requestId: res.requestId }),
      };
    }

    case "statements_download": {
      // Validate the statement id belongs to this item BEFORE download. The
      // SDK's `statementsDownload` is token-bound, so this pre-check avoids a
      // paid misrouted download.
      const list = await adapter.listStatements(accessToken);
      const found = list.data.accounts.some((a) =>
        a.statements.some((s) => s.statement_id === parsed.statementId),
      );
      if (!found) throw new ProductServiceError(400, "statement_not_found");
      const res = await adapter.downloadStatement(accessToken, parsed.statementId!);
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: {
          statusCode: 200,
          body: undefined,
          pdf: res.buffer,
          pdfFilename: PDF_FILENAMES.statements_download,
        },
      };
    }

    case "assets_create": {
      const handle = await adapter.createAssetReport(accessToken, parsed.daysRequested ?? 30);
      const dto = await persistReport(adapter, ownerUserId, itemId, handle, null);
      return {
        state: "requested",
        requestId: handle.requestId ?? currentRequestId,
        http: okJsonResult(action, "requested", dto, { requestId: handle.requestId }),
      };
    }

    case "assets_check": {
      const report = resolveOwnedReport(parsed.reportId!, itemId, ownerUserId);
      const token = assetReports.getToken(report.id, ownerUserId);
      if (token === undefined) throw new ProductServiceError(500, "report_token_missing");
      const res = await adapter.getAssetReport(token);
      assetReports.updateState(report.id, ownerUserId, "ready");
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "ready", res.data, { requestId: res.requestId }),
      };
    }

    case "assets_download": {
      const report = resolveOwnedReport(parsed.reportId!, itemId, ownerUserId);
      const token = assetReports.getToken(report.id, ownerUserId);
      if (token === undefined) throw new ProductServiceError(500, "report_token_missing");
      const res = await adapter.downloadAssetReport(token);
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: {
          statusCode: 200,
          body: undefined,
          pdf: res.buffer,
          pdfFilename: PDF_FILENAMES.assets_download,
        },
      };
    }

    case "assets_refresh": {
      const report = resolveOwnedReport(parsed.reportId!, itemId, ownerUserId);
      const oldToken = assetReports.getToken(report.id, ownerUserId);
      if (oldToken === undefined) throw new ProductServiceError(500, "report_token_missing");
      const handle = await adapter.refreshAssetReport(oldToken, parsed.daysRequested ?? 30);
      // A refresh creates a SEPARATE row (parent = the original local row), and
      // the original token is retained for cleanup.
      const dto = await persistReport(adapter, ownerUserId, itemId, handle, report.id);
      return {
        state: "requested",
        requestId: handle.requestId ?? currentRequestId,
        http: okJsonResult(action, "requested", dto, { requestId: handle.requestId }),
      };
    }

    case "assets_remove": {
      const report = resolveOwnedReport(parsed.reportId!, itemId, ownerUserId);
      const token = assetReports.getToken(report.id, ownerUserId);
      if (token === undefined) throw new ProductServiceError(500, "report_token_missing");
      const res = await adapter.removeAssetReport(token);
      // Provider removed the report: only now delete the local row.
      assetReports.delete(report.id, ownerUserId);
      return {
        state: "ready",
        requestId: res.requestId ?? currentRequestId,
        http: okJsonResult(action, "ready", { removed: report.id }, { requestId: res.requestId }),
      };
    }

    case "consent_check": {
      // Explicit provider itemGet: return only provider product arrays and
      // item identity. `null` means unknown (Plaid did not report it).
      const itemResp = await plaid.itemGet(
        { access_token: accessToken },
        { timeout: 2_000, maxContentLength: 256 * 1024 },
      );
      const item = itemResp.data.item;
      return {
        state: "ready",
        http: okJsonResult(action, "ready", {
          itemId: item.item_id,
          status: itemResp.data.status ?? null,
          products: {
            products: item?.products ?? null,
            available: item?.available_products ?? null,
            consented: item?.consented_products ?? null,
          },
          checkedAt: Date.now(),
        }),
      };
    }
    default:
      throw new Error(`unhandled product action: ${action}`);
  }
}

/** Raised when an asset report was created remotely but could not be persisted. */
class PersistFailureError extends Error {
  readonly unconfirmed: boolean;
  readonly requestId?: string;

  constructor(unconfirmed: boolean, requestId?: string) {
    super("asset_report_persist_failed");
    this.name = "PersistFailureError";
    this.unconfirmed = unconfirmed;
    if (requestId !== undefined) this.requestId = requestId;
  }
}

/**
 * Persist a freshly created/refreshed asset report. On a DB insert failure the
 * NEW remote report is best-effort removed; if that cleanup also fails the
 * flag is set so the action becomes `unconfirmed` rather than failed. Either
 * way the caller returns a fixed 503 with the request id and is never blindly
 * retried (the store's reserveAction serializes retries).
 */
async function persistReport(
  adapter: ProductAdapter,
  ownerUserId: number,
  itemId: string,
  handle: AssetReportHandleLike,
  parentId: string | null,
): Promise<AssetReportDto> {
  try {
    return assetReports.insert({
      ownerUserId,
      itemId,
      reportId: handle.reportId,
      token: handleToken(handle),
      ...(parentId !== null ? { parentId } : {}),
    });
  } catch {
    let unconfirmed = false;
    try {
      await adapter.removeAssetReport(handleToken(handle));
    } catch {
      unconfirmed = true;
    }
    throw new PersistFailureError(unconfirmed, handle.requestId);
  }
}

// ── Disconnect cleanup (used by the Link executor) ────────────────────────

/**
 * Best-effort owned asset-report cleanup after an item is disconnected. Only
 * rows confirmed removed by the provider are deleted locally; failed rows and
 * their tokens are retained so a later cleanup can retry. Never logs raw
 * credentials. Returns the ids of reports that could not be removed.
 *
 * A caller may pass a held `assets_remove` reservation via `options.heldAttemptId`
 * (the Link executor holds the per-item action lock while it tears the item
 * down). The id must resolve to an attempt owned by the caller, on the SAME
 * item, still `running`, and for the `assets_remove` action; otherwise a fixed
 * `invalid_cleanup_attempt` error is raised. A valid held attempt is NOT
 * re-reserved by this helper. Without one, the helper reserves an
 * `assets_remove` slot itself, holds it for the whole loop and releases it in a
 * finally, so a later cleanup or policy edit is never blocked by a lingering
 * running lease.
 *
 * Each report's token read/decrypt is inside its own try/catch: a single
 * corrupt token keeps that row, is reported as remaining, and never aborts the
 * item disconnect.
 */
export async function cleanupAssetReportsForDisconnect(
  ownerUserId: number,
  itemId: string,
  options: { heldAttemptId?: string; maxDurationMs?: number } = {},
): Promise<{ remainingReportIds: string[] }> {
  const reports = assetReports.listByOwnedItem(ownerUserId, itemId);
  const remaining = () => ({ remainingReportIds: assetReports.listByOwnedItem(ownerUserId, itemId).map((r) => r.id) });
  let attemptId = options.heldAttemptId;
  let selfReserved = false;
  if (attemptId === undefined) {
    const reservation = productActionAttempts.reserveAction({ itemId, action: "assets_remove", ownerUserId });
    if (!reservation.ok) return remaining();
    attemptId = reservation.attempt.id;
    selfReserved = true;
  }
  const attempt = productActionAttempts.get(attemptId, ownerUserId);
  if (!attempt || attempt.itemId !== itemId || attempt.action !== "assets_remove" || attempt.state !== "running") {
    throw new ProductServiceError(409, "invalid_cleanup_attempt");
  }
  const budgetMs = Math.max(0, Math.min(60_000, options.maxDurationMs ?? 60_000, attempt.startedAt + ACTION_RUNNING_EXPIRY_MS - Date.now() - 5_000));
  const deadline = performance.now() + budgetMs;
  const controller = new AbortController();
  let rejectDeadline: (error: Error) => void = () => {};
  const expired = new Promise<never>((_, reject) => { rejectDeadline = reject; });
  const timer = setTimeout(() => {
    controller.abort();
    rejectDeadline(new ProductServiceError(504, "cleanup_deadline"));
  }, budgetMs);
  try {
    for (const report of reports) {
      const left = deadline - performance.now();
      if (left <= 0 || controller.signal.aborted || productActionAttempts.get(attemptId, ownerUserId)?.state !== "running") break;
      try {
        const token = assetReports.getToken(report.id, ownerUserId);
        if (token === undefined) continue;
        await Promise.race([
          defaultAdapter.removeAssetReport(token, { signal: controller.signal, timeoutMs: Math.max(1, Math.min(60_000, left)) }),
          expired,
        ]);
        if (controller.signal.aborted || performance.now() >= deadline) break;
        assetReports.delete(report.id, ownerUserId);
      } catch {
        if (controller.signal.aborted || performance.now() >= deadline) break;
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (selfReserved) {
      productActionAttempts.setState(attemptId, ownerUserId, remaining().remainingReportIds.length === 0 ? "ready" : "failed");
    }
  }
  return remaining();
}

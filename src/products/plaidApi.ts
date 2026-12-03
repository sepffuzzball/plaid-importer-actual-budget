import type {
  AccountAssets,
  AccountBalance,
  AccountBase,
  AccountsBalanceGetRequest,
  APR,
  AssetReport,
  AssetReportAccountBalance,
  AssetReportCreateRequest,
  AssetReportGetRequest,
  AssetReportItem,
  AssetReportPDFGetRequest,
  AssetReportRefreshRequest,
  AssetReportRemoveRequest,
  CreditCardLiability,
  HistoricalBalance,
  Holding,
  InvestmentAccount,
  InvestmentsHoldingsGetRequest,
  InvestmentsRefreshRequest,
  InvestmentsTransactionsGetRequest,
  InvestmentTransaction,
  LiabilitiesGetRequest,
  MortgageInterestRate,
  MortgageLiability,
  PlaidApi,
  Security,
  StatementsAccount,
  StatementsDownloadRequest,
  StatementsListRequest,
  StatementsRefreshRequest,
  StatementsStatement,
  StudentLoan,
  TransactionsRecurringGetRequest,
  TransactionsRefreshRequest,
  TransactionStream,
  TransactionStreamAmount,
} from "plaid";

import { plaid as defaultPlaid } from "../plaid/client.js";

// ---------------------------------------------------------------------------
// Transport bounds. Every SDK call is made with these Axios request options so
// that a hung provider or an oversized response cannot blow up the process.
// PDFs use a larger dedicated cap because they are binary and are allowed to be
// big, while JSON read calls get a conservative safe cap. The caps are enforced
// during receive (axios maxContentLength), not after the body is buffered.
// ---------------------------------------------------------------------------
export const AXIOS_TIMEOUT_MS = 60_000;
export const JSON_MAX_BYTES = 50 * 1024 * 1024;
export const PDF_MAX_BYTES = 25 * 1024 * 1024;

const READ_OPTIONS = {
  timeout: AXIOS_TIMEOUT_MS,
  maxContentLength: JSON_MAX_BYTES,
} as const;

const PDF_OPTIONS = {
  responseType: "arraybuffer" as const,
  maxContentLength: PDF_MAX_BYTES,
  timeout: AXIOS_TIMEOUT_MS,
} as const;

// ---------------------------------------------------------------------------
// Investment transactions pagination limits.
// ---------------------------------------------------------------------------
export const INVESTMENT_PAGE_COUNT = 250;
export const INVESTMENT_MAX_PAGES = 20;
export const INVESTMENT_MAX_RECORDS = 5_000;
export const INVESTMENT_MAX_BYTES = 10 * 1024 * 1024;
export const INVESTMENT_MAX_MS = 60_000;

// ---------------------------------------------------------------------------
// Client injection. The singleton is the default; tests may inject a fake.
// ---------------------------------------------------------------------------
export type PlaidClient = PlaidApi;

export interface PlaidAdapterOptions {
  client?: PlaidClient;
  /**
   * Optional in-flight abort signal. Only the asset-report removal request
   * consumes it; the other adapters keep their existing request options.
   */
  signal?: AbortSignal;
  /** Optional request timeout budget in ms, clamped to [1, AXIOS_TIMEOUT_MS]. */
  timeoutMs?: number;
}

function clientOf(options?: PlaidAdapterOptions): PlaidClient {
  return options?.client ?? defaultPlaid;
}

// ---------------------------------------------------------------------------
// Bounded adapter errors. These are safe to surface to a caller / sanitizer.
// ---------------------------------------------------------------------------
export type PlaidAdapterCode =
  | "product_limit_exceeded"
  | "product_no_progress"
  | "product_invalid_response";

export class PlaidAdapterError extends Error {
  readonly code: PlaidAdapterCode;

  constructor(code: PlaidAdapterCode, message: string) {
    super(message);
    this.name = "PlaidAdapterError";
    this.code = code;
  }
}

function limitExceeded(message: string): PlaidAdapterError {
  return new PlaidAdapterError("product_limit_exceeded", message);
}

function noProgress(): PlaidAdapterError {
  return new PlaidAdapterError(
    "product_no_progress",
    "Plaid returned no records while more were expected",
  );
}

function invalidResponse(message: string): PlaidAdapterError {
  return new PlaidAdapterError("product_invalid_response", message);
}

// ---------------------------------------------------------------------------
// Monotonic deadline. A single budget covers the whole investment-transactions
// fetch, including the before-request hook, every page request, and the final
// parse. The clock and timers are injectable so tests can advance time
// deterministically without waiting real seconds.
// ---------------------------------------------------------------------------
export type DeadlineClock = () => number;

export interface DeadlineControls {
  /** Monotonic clock; defaults to Date.now. */
  clock?: DeadlineClock;
  /** Schedules a timer; defaults to setTimeout. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  /** Cancels a timer scheduled via setTimer; defaults to clearTimeout. */
  clearTimer?: (timer: unknown) => void;
}

interface DeadlineInternals {
  clock: DeadlineClock;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
}

function deadlineInternals(controls: DeadlineControls | undefined): DeadlineInternals {
  return {
    clock: controls?.clock ?? Date.now,
    setTimer:
      controls?.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms)),
    clearTimer:
      controls?.clearTimer ??
      ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>)),
  };
}

class Deadline {
  readonly #start: number;
  readonly #budget: number;
  readonly #clock: DeadlineClock;
  readonly #setTimer: (fn: () => void, ms: number) => unknown;
  readonly #clearTimer: (timer: unknown) => void;

  constructor(budget: number, controls?: DeadlineControls) {
    const internals = deadlineInternals(controls);
    this.#budget = budget;
    this.#clock = internals.clock;
    this.#setTimer = internals.setTimer;
    this.#clearTimer = internals.clearTimer;
    this.#start = internals.clock();
  }

  remaining(): number {
    return this.#start + this.#budget - this.#clock();
  }

  expired(): boolean {
    return this.remaining() <= 0;
  }

  ensure(message = "Investment transactions exceeded the time budget"): void {
    if (this.expired()) {
      throw limitExceeded(message);
    }
  }

  runTimer(fn: () => void, ms: number): unknown {
    return this.#setTimer(fn, ms);
  }

  clearTimer(timer: unknown): void {
    this.#clearTimer(timer);
  }
}

/**
 * Bounds an arbitrary async step (the before-request hook) so a hung hook
 * cannot stall the fetch. If the deadline has already passed, or the timer
 * fires first, the fetch is aborted with a fixed limit error.
 */
function raceWithDeadline<T>(
  deadline: Deadline,
  task: () => Promise<T> | T,
): Promise<T> {
  const remaining = deadline.remaining();
  if (remaining <= 0) {
    return Promise.reject(limitExceeded("Investment transactions exceeded the time budget"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = deadline.runTimer(() => {
      if (!settled) {
        settled = true;
        reject(limitExceeded("Investment transactions exceeded the time budget"));
      }
    }, remaining);
    const settle = (action: () => void): void => {
      if (!settled) {
        settled = true;
        deadline.clearTimer(timer);
        action();
      }
    };
    try {
      Promise.resolve()
        .then(task)
        .then(
          (value) => settle(() => resolve(value)),
          (error) => settle(() => reject(error)),
        );
    } catch (error) {
      settle(() => reject(error));
    }
  });
}

/**
 * Runs a single HTTP page under the same monotonic deadline, wiring an
 * AbortController whose timer is set to the remaining budget. The caller is
 * responsible for rechecking expiry and mapping transport errors after the
 * call returns, so no SDK instance is patched.
 */
function callWithDeadline<T>(
  deadline: Deadline,
  invoke: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const remaining = deadline.remaining();
  let timer: unknown;
  if (remaining <= 0) {
    controller.abort();
  } else {
    timer = deadline.runTimer(() => controller.abort(), remaining);
  }
  return invoke(controller.signal).finally(() => {
    if (remaining > 0) {
      deadline.clearTimer(timer);
    }
  });
}

/**
 * True only for transport-level failures that represent a bounded
 * timeout/abort/truncation rather than a provider application error. A plain
 * non-2xx from Plaid (ERR_BAD_RESPONSE without a content-length marker) is left
 * for the caller to sanitize.
 */
function isTransportLimitError(error: unknown): boolean {
  const e = error as { code?: unknown; name?: unknown; message?: unknown };
  if (
    e.code === "ECONNABORTED" ||
    e.code === "ERR_CANCELED" ||
    e.name === "CanceledError"
  ) {
    return true;
  }
  if (e.code === "ERR_BAD_RESPONSE" && typeof e.message === "string") {
    return /maxContentLength|content length|length of response/i.test(e.message);
  }
  return false;
}

// ---------------------------------------------------------------------------
// JSON allowlisting. We never spread a raw SDK response; we pick known fields
// only, and we include optional fields only when they are present on the
// object. null is preserved and is never coerced to 0. Unknown/sentinel keys
// (access_token, public_token, asset_report_token, client_id, secret, item,
// config, headers, request, etc.) are therefore dropped by construction.
// ---------------------------------------------------------------------------
function optionalRequestId(id: string | undefined): { requestId?: string } {
  return id === undefined ? {} : { requestId: id };
}

// ---------------------------------------------------------------------------
// Account / balance summaries
// ---------------------------------------------------------------------------
export interface NormalizedAccountBalance {
  current: number | null;
  available: number | null;
  limit: number | null;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
  last_updated_datetime?: string | null;
}

export interface NormalizedInvestmentBalance extends NormalizedAccountBalance {
  margin_loan_amount?: number | null;
}

export interface NormalizedAccountSummary {
  account_id: string;
  name: string;
  mask: string | null;
  type: string;
  subtype: string | null;
  balances: NormalizedAccountBalance;
}

export interface NormalizedInvestmentAccount {
  account_id: string;
  name: string;
  mask: string | null;
  type: string;
  subtype: string | null;
  balances: NormalizedInvestmentBalance;
}

function normalizeAccountBalance(b: AccountBalance): NormalizedAccountBalance {
  const out: NormalizedAccountBalance = {
    current: b.current,
    available: b.available,
    limit: b.limit,
    iso_currency_code: b.iso_currency_code,
    unofficial_currency_code: b.unofficial_currency_code,
  };
  if (b.last_updated_datetime !== undefined) {
    out.last_updated_datetime = b.last_updated_datetime;
  }
  return out;
}

function normalizeInvestmentBalance(
  b: InvestmentAccount["balances"],
): NormalizedInvestmentBalance {
  const out: NormalizedInvestmentBalance = {
    current: b.current,
    available: b.available,
    limit: b.limit,
    iso_currency_code: b.iso_currency_code,
    unofficial_currency_code: b.unofficial_currency_code,
    margin_loan_amount: b.margin_loan_amount,
  };
  if (b.last_updated_datetime !== undefined) {
    out.last_updated_datetime = b.last_updated_datetime;
  }
  return out;
}

function normalizeAccount(a: AccountBase): NormalizedAccountSummary {
  return {
    account_id: a.account_id,
    name: a.name,
    mask: a.mask,
    type: a.type,
    subtype: a.subtype,
    balances: normalizeAccountBalance(a.balances),
  };
}

function normalizeInvestmentAccount(a: InvestmentAccount): NormalizedInvestmentAccount {
  return {
    account_id: a.account_id,
    name: a.name,
    mask: a.mask,
    type: a.type,
    subtype: a.subtype,
    balances: normalizeInvestmentBalance(a.balances),
  };
}

// ---------------------------------------------------------------------------
// Liabilities
// ---------------------------------------------------------------------------
export interface NormalizedApr {
  apr_percentage: number;
  apr_type: string;
  balance_subject_to_apr: number | null;
  interest_charge_amount: number | null;
}

export interface NormalizedCreditCardLiability {
  account_id: string | null;
  is_overdue: boolean | null;
  last_payment_amount: number | null;
  last_payment_date: string | null;
  last_statement_issue_date: string | null;
  last_statement_balance: number | null;
  minimum_payment_amount: number | null;
  next_payment_due_date: string | null;
  aprs: NormalizedApr[];
}

export interface NormalizedMortgageLiability {
  account_id: string;
  current_late_fee: number | null;
  escrow_balance: number | null;
  has_pmi: boolean | null;
  has_prepayment_penalty: boolean | null;
  interest_rate: { percentage: number | null; type: string | null };
  last_payment_amount: number | null;
  last_payment_date: string | null;
  loan_type_description: string | null;
  loan_term: string | null;
  maturity_date: string | null;
  next_monthly_payment: number | null;
  next_payment_due_date: string | null;
  origination_date: string | null;
  origination_principal_amount: number | null;
  past_due_amount: number | null;
  ytd_interest_paid: number | null;
  ytd_principal_paid: number | null;
}

export interface NormalizedStudentLoanStatus {
  end_date: string | null;
  type: string;
}

export interface NormalizedStudentLoan {
  account_id: string | null;
  disbursement_dates: Array<string> | null;
  expected_payoff_date: string | null;
  interest_rate_percentage: number;
  is_overdue: boolean | null;
  last_payment_amount: number | null;
  last_payment_date: string | null;
  last_statement_balance?: number | null;
  last_statement_issue_date: string | null;
  loan_name: string | null;
  loan_status: NormalizedStudentLoanStatus;
  minimum_payment_amount: number | null;
  next_payment_due_date: string | null;
  origination_date: string | null;
  origination_principal_amount: number | null;
  outstanding_interest_amount: number | null;
  ytd_interest_paid: number | null;
  ytd_principal_paid: number | null;
}

export interface NormalizedLiabilities {
  accounts: NormalizedAccountSummary[];
  liabilities: {
    credit: NormalizedCreditCardLiability[] | null;
    mortgage: NormalizedMortgageLiability[] | null;
    student: NormalizedStudentLoan[] | null;
  };
}

function normalizeApr(apr: APR): NormalizedApr {
  return {
    apr_percentage: apr.apr_percentage,
    apr_type: apr.apr_type,
    balance_subject_to_apr: apr.balance_subject_to_apr,
    interest_charge_amount: apr.interest_charge_amount,
  };
}

function normalizeCreditCard(l: CreditCardLiability): NormalizedCreditCardLiability {
  return {
    account_id: l.account_id,
    is_overdue: l.is_overdue,
    last_payment_amount: l.last_payment_amount,
    last_payment_date: l.last_payment_date,
    last_statement_issue_date: l.last_statement_issue_date,
    last_statement_balance: l.last_statement_balance,
    minimum_payment_amount: l.minimum_payment_amount,
    next_payment_due_date: l.next_payment_due_date,
    aprs: l.aprs.map((apr) => normalizeApr(apr)),
  };
}

function normalizeMortgageInterestRate(
  r: MortgageInterestRate,
): { percentage: number | null; type: string | null } {
  return { percentage: r.percentage, type: r.type };
}

function normalizeMortgage(m: MortgageLiability): NormalizedMortgageLiability {
  return {
    account_id: m.account_id,
    current_late_fee: m.current_late_fee,
    escrow_balance: m.escrow_balance,
    has_pmi: m.has_pmi,
    has_prepayment_penalty: m.has_prepayment_penalty,
    interest_rate: normalizeMortgageInterestRate(m.interest_rate),
    last_payment_amount: m.last_payment_amount,
    last_payment_date: m.last_payment_date,
    loan_type_description: m.loan_type_description,
    loan_term: m.loan_term,
    maturity_date: m.maturity_date,
    next_monthly_payment: m.next_monthly_payment,
    next_payment_due_date: m.next_payment_due_date,
    origination_date: m.origination_date,
    origination_principal_amount: m.origination_principal_amount,
    past_due_amount: m.past_due_amount,
    ytd_interest_paid: m.ytd_interest_paid,
    ytd_principal_paid: m.ytd_principal_paid,
  };
}

function normalizeStudentLoan(s: StudentLoan): NormalizedStudentLoan {
  const out: NormalizedStudentLoan = {
    account_id: s.account_id,
    disbursement_dates: s.disbursement_dates,
    expected_payoff_date: s.expected_payoff_date,
    interest_rate_percentage: s.interest_rate_percentage,
    is_overdue: s.is_overdue,
    last_payment_amount: s.last_payment_amount,
    last_payment_date: s.last_payment_date,
    last_statement_issue_date: s.last_statement_issue_date,
    loan_name: s.loan_name,
    loan_status: { end_date: s.loan_status.end_date, type: s.loan_status.type },
    minimum_payment_amount: s.minimum_payment_amount,
    next_payment_due_date: s.next_payment_due_date,
    origination_date: s.origination_date,
    origination_principal_amount: s.origination_principal_amount,
    outstanding_interest_amount: s.outstanding_interest_amount,
    ytd_interest_paid: s.ytd_interest_paid,
    ytd_principal_paid: s.ytd_principal_paid,
  };
  if (s.last_statement_balance !== undefined) {
    out.last_statement_balance = s.last_statement_balance;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Recurring transaction streams
// ---------------------------------------------------------------------------
export interface NormalizedStreamAmount {
  amount?: number;
  iso_currency_code?: string | null;
  unofficial_currency_code?: string | null;
}

export interface NormalizedStream {
  stream_id: string;
  account_id: string;
  description: string;
  merchant_name: string | null;
  frequency: string;
  status: string;
  is_active: boolean;
  first_date: string;
  last_date: string;
  predicted_next_date?: string | null;
  average_amount: NormalizedStreamAmount;
  last_amount: NormalizedStreamAmount;
}

export interface NormalizedRecurring {
  inflow_streams: NormalizedStream[];
  outflow_streams: NormalizedStream[];
}

function normalizeStreamAmount(a: TransactionStreamAmount): NormalizedStreamAmount {
  const out: NormalizedStreamAmount = {};
  if (a.amount !== undefined) out.amount = a.amount;
  if (a.iso_currency_code !== undefined) out.iso_currency_code = a.iso_currency_code;
  if (a.unofficial_currency_code !== undefined) {
    out.unofficial_currency_code = a.unofficial_currency_code;
  }
  return out;
}

function normalizeStream(s: TransactionStream): NormalizedStream {
  const out: NormalizedStream = {
    stream_id: s.stream_id,
    account_id: s.account_id,
    description: s.description,
    merchant_name: s.merchant_name,
    frequency: s.frequency,
    status: s.status,
    is_active: s.is_active,
    first_date: s.first_date,
    last_date: s.last_date,
    average_amount: normalizeStreamAmount(s.average_amount),
    last_amount: normalizeStreamAmount(s.last_amount),
  };
  if (s.predicted_next_date !== undefined) {
    out.predicted_next_date = s.predicted_next_date;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Holdings / securities / investment transactions
// ---------------------------------------------------------------------------
export interface NormalizedHolding {
  account_id: string;
  security_id: string;
  institution_price: number;
  institution_price_as_of?: string | null;
  institution_price_datetime?: string | null;
  institution_value: number;
  cost_basis: number | null;
  quantity: number;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
  vested_quantity?: number | null;
  vested_value?: number | null;
}

export interface NormalizedSecurity {
  security_id: string;
  name: string | null;
  type: string | null;
  subtype?: string | null;
  ticker_symbol: string | null;
  isin: string | null;
  cusip: string | null;
  sedol: string | null;
  close_price: number | null;
  close_price_as_of: string | null;
  update_datetime?: string | null;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
  market_identifier_code: string | null;
  cfi_code: string | null;
  proxy_security_id: string | null;
  is_cash_equivalent: boolean | null;
}

export interface NormalizedInvestmentTransaction {
  investment_transaction_id: string;
  account_id: string;
  security_id: string | null;
  date: string;
  transaction_datetime?: string | null;
  name: string;
  quantity: number;
  amount: number;
  price: number;
  fees: number | null;
  type: string;
  subtype: string;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
}

export interface NormalizedHoldings {
  accounts: NormalizedInvestmentAccount[];
  holdings: NormalizedHolding[];
  securities: NormalizedSecurity[];
}

export interface NormalizedInvestmentTransactions {
  accounts: NormalizedInvestmentAccount[];
  investment_transactions: NormalizedInvestmentTransaction[];
  securities: NormalizedSecurity[];
}

function normalizeHolding(h: Holding): NormalizedHolding {
  const out: NormalizedHolding = {
    account_id: h.account_id,
    security_id: h.security_id,
    institution_price: h.institution_price,
    institution_value: h.institution_value,
    cost_basis: h.cost_basis,
    quantity: h.quantity,
    iso_currency_code: h.iso_currency_code,
    unofficial_currency_code: h.unofficial_currency_code,
  };
  if (h.institution_price_as_of !== undefined) {
    out.institution_price_as_of = h.institution_price_as_of;
  }
  if (h.institution_price_datetime !== undefined) {
    out.institution_price_datetime = h.institution_price_datetime;
  }
  if (h.vested_quantity !== undefined) out.vested_quantity = h.vested_quantity;
  if (h.vested_value !== undefined) out.vested_value = h.vested_value;
  return out;
}

function normalizeSecurity(s: Security): NormalizedSecurity {
  const out: NormalizedSecurity = {
    security_id: s.security_id,
    name: s.name,
    type: s.type,
    ticker_symbol: s.ticker_symbol,
    isin: s.isin,
    cusip: s.cusip,
    sedol: s.sedol,
    close_price: s.close_price,
    close_price_as_of: s.close_price_as_of,
    iso_currency_code: s.iso_currency_code,
    unofficial_currency_code: s.unofficial_currency_code,
    market_identifier_code: s.market_identifier_code,
    cfi_code: s.cfi_code,
    proxy_security_id: s.proxy_security_id,
    is_cash_equivalent: s.is_cash_equivalent,
  };
  if (s.subtype !== undefined) out.subtype = s.subtype;
  if (s.update_datetime !== undefined) out.update_datetime = s.update_datetime;
  return out;
}

function normalizeInvestmentTransaction(
  t: InvestmentTransaction,
): NormalizedInvestmentTransaction {
  const out: NormalizedInvestmentTransaction = {
    investment_transaction_id: t.investment_transaction_id,
    account_id: t.account_id,
    security_id: t.security_id,
    date: t.date,
    name: t.name,
    quantity: t.quantity,
    amount: t.amount,
    price: t.price,
    fees: t.fees,
    type: t.type,
    subtype: t.subtype,
    iso_currency_code: t.iso_currency_code,
    unofficial_currency_code: t.unofficial_currency_code,
  };
  if (t.transaction_datetime !== undefined) {
    out.transaction_datetime = t.transaction_datetime;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------
export interface NormalizedStatement {
  statement_id: string;
  date_posted?: string | null;
  month: number;
  year: number;
}

export interface NormalizedStatementAccount {
  account_id: string;
  account_mask: string;
  account_name: string;
  account_official_name: string;
  account_type: string;
  account_subtype: string;
  statements: NormalizedStatement[];
}

export interface NormalizedStatements {
  institution_id: string;
  institution_name: string;
  accounts: NormalizedStatementAccount[];
}

function normalizeStatement(s: StatementsStatement): NormalizedStatement {
  const out: NormalizedStatement = {
    statement_id: s.statement_id,
    month: s.month,
    year: s.year,
  };
  if (s.date_posted !== undefined) out.date_posted = s.date_posted;
  return out;
}

function normalizeStatementAccount(a: StatementsAccount): NormalizedStatementAccount {
  return {
    account_id: a.account_id,
    account_mask: a.account_mask,
    account_name: a.account_name,
    account_official_name: a.account_official_name,
    account_type: a.account_type,
    account_subtype: a.account_subtype,
    statements: a.statements.map((s) => normalizeStatement(s)),
  };
}

// ---------------------------------------------------------------------------
// Asset reports
// ---------------------------------------------------------------------------
export interface NormalizedAssetBalance {
  current: number | null;
  available: number | null;
  limit: number | null;
  margin_loan_amount: number | null;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
}

export interface NormalizedHistoricalBalance {
  date: string;
  current: number;
  iso_currency_code: string | null;
  unofficial_currency_code: string | null;
}

export interface NormalizedAssetAccount {
  account_id: string;
  name: string;
  official_name: string | null;
  mask: string | null;
  type: string;
  subtype: string | null;
  days_available: number;
  balances: NormalizedAssetBalance;
  historical_balances: NormalizedHistoricalBalance[];
}

export interface NormalizedAssetReportItem {
  item_id: string;
  institution_name: string;
  institution_id: string;
  date_last_updated: string;
  accounts: NormalizedAssetAccount[];
}

export interface NormalizedAssetReport {
  asset_report_id: string;
  date_generated: string;
  days_requested: number;
  items: NormalizedAssetReportItem[];
}

function normalizeAssetReportBalance(
  b: AssetReportAccountBalance,
): NormalizedAssetBalance {
  return {
    current: b.current,
    available: b.available,
    limit: b.limit,
    margin_loan_amount: b.margin_loan_amount,
    iso_currency_code: b.iso_currency_code,
    unofficial_currency_code: b.unofficial_currency_code,
  };
}

function normalizeHistoricalBalance(hb: HistoricalBalance): NormalizedHistoricalBalance {
  return {
    date: hb.date,
    current: hb.current,
    iso_currency_code: hb.iso_currency_code,
    unofficial_currency_code: hb.unofficial_currency_code,
  };
}

function normalizeAccountAssets(a: AccountAssets): NormalizedAssetAccount {
  return {
    account_id: a.account_id,
    name: a.name,
    official_name: a.official_name,
    mask: a.mask,
    type: a.type,
    subtype: a.subtype,
    days_available: a.days_available,
    balances: normalizeAssetReportBalance(a.balances),
    historical_balances: a.historical_balances.map((hb) => normalizeHistoricalBalance(hb)),
  };
}

function normalizeAssetReportItem(item: AssetReportItem): NormalizedAssetReportItem {
  return {
    item_id: item.item_id,
    institution_name: item.institution_name,
    institution_id: item.institution_id,
    date_last_updated: item.date_last_updated,
    accounts: item.accounts.map((a) => normalizeAccountAssets(a)),
  };
}

function normalizeAssetReport(report: AssetReport): NormalizedAssetReport {
  return {
    asset_report_id: report.asset_report_id,
    date_generated: report.date_generated,
    days_requested: report.days_requested,
    items: report.items.map((item) => normalizeAssetReportItem(item)),
  };
}

// ---------------------------------------------------------------------------
// Raw-body helpers for investment-transaction paging. The per-page budget must
// count the actual received bytes before JSON.parse, so we request the body as
// raw text (responseType 'text', identity transformResponse) and parse after
// measuring its UTF-8 length.
// ---------------------------------------------------------------------------
const identityTransform = (data: unknown): unknown => data;

function asRawText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  throw invalidResponse("Investment transactions body was not text");
}

interface InvestmentPageData {
  total: number;
  rows: unknown[];
  securities: unknown[];
  accounts: unknown[];
  requestId?: string;
}

function parseInvestmentPage(raw: string): InvestmentPageData {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw invalidResponse("Investment transactions body was not valid JSON");
  }
  const total = data.total_investment_transactions;
  if (typeof total !== "number" || !Number.isInteger(total) || total < 0) {
    throw invalidResponse("total_investment_transactions was not a non-negative integer");
  }
  const rows = data.investment_transactions;
  const securities = data.securities;
  const accounts = data.accounts;
  if (!Array.isArray(rows) || !Array.isArray(securities) || !Array.isArray(accounts)) {
    throw invalidResponse("Investment transactions response was missing array fields");
  }
  const requestId = data.request_id;
  const result: InvestmentPageData = { total, rows, securities, accounts };
  if (typeof requestId === "string") {
    result.requestId = requestId;
  }
  return result;
}

/**
 * Reads a single response header case-insensitively, returning only a bounded
 * primitive string. Never leaks an object or array as the trailing header.
 */
function headerValue(headers: unknown, name: string): string | undefined {
  if (headers === null || typeof headers !== "object") return undefined;
  const source = headers as Record<string, unknown>;
  const key = Object.keys(source).find(
    (k) => k.toLowerCase() === name.toLowerCase(),
  );
  if (key === undefined) return undefined;
  const value = source[key];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return undefined;
}

// ---------------------------------------------------------------------------
// PDF handling
// ---------------------------------------------------------------------------
function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  throw invalidResponse("Statement/asset PDF did not return binary data");
}

function validatePdf(buf: Buffer): Buffer {
  if (buf.length > PDF_MAX_BYTES) {
    throw limitExceeded("PDF exceeded the configured size cap");
  }
  if (buf.length < 5 || buf.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw invalidResponse("PDF response did not begin with %PDF-");
  }
  return buf;
}

async function fetchPdf(
  call: (
    options: typeof PDF_OPTIONS,
  ) => Promise<{ data: unknown; headers?: unknown }>,
): Promise<{ buffer: Buffer; requestId?: string }> {
  const res = await call(PDF_OPTIONS);
  const buffer = validatePdf(toBuffer(res.data));
  const requestId = headerValue(res.headers, "Plaid-Request-ID");
  return requestId === undefined ? { buffer } : { buffer, requestId };
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------
export async function fetchLiabilities(
  accessToken: string,
  accountIds?: string[],
  options?: PlaidAdapterOptions,
): Promise<{ data: NormalizedLiabilities; requestId?: string }> {
  const client = clientOf(options);
  const req: LiabilitiesGetRequest = { access_token: accessToken };
  if (accountIds && accountIds.length > 0) {
    req.options = { account_ids: accountIds };
  }
  const res = await client.liabilitiesGet(req, READ_OPTIONS);

  const data: NormalizedLiabilities = {
    accounts: res.data.accounts.map((a) => normalizeAccount(a)),
    liabilities: {
      credit:
        res.data.liabilities.credit === null
          ? null
          : res.data.liabilities.credit.map((c) => normalizeCreditCard(c)),
      mortgage:
        res.data.liabilities.mortgage === null
          ? null
          : res.data.liabilities.mortgage.map((m) => normalizeMortgage(m)),
      student:
        res.data.liabilities.student === null
          ? null
          : res.data.liabilities.student.map((s) => normalizeStudentLoan(s)),
    },
  };
  return { data, ...optionalRequestId(res.data.request_id) };
}

export async function fetchBalances(
  accessToken: string,
  accountIds?: string[],
  options?: PlaidAdapterOptions,
): Promise<{ data: { accounts: NormalizedAccountSummary[] }; requestId?: string }> {
  const client = clientOf(options);
  const req: AccountsBalanceGetRequest = { access_token: accessToken };
  if (accountIds && accountIds.length > 0) {
    req.options = { account_ids: accountIds };
  }
  const res = await client.accountsBalanceGet(req, READ_OPTIONS);
  return {
    data: { accounts: res.data.accounts.map((a) => normalizeAccount(a)) },
    ...optionalRequestId(res.data.request_id),
  };
}

export async function fetchRecurring(
  accessToken: string,
  accountIds?: string[],
  options?: PlaidAdapterOptions,
): Promise<{ data: NormalizedRecurring; requestId?: string }> {
  const client = clientOf(options);
  const req: TransactionsRecurringGetRequest = { access_token: accessToken };
  if (accountIds && accountIds.length > 0) {
    req.account_ids = accountIds;
  }
  const res = await client.transactionsRecurringGet(req, READ_OPTIONS);
  const data: NormalizedRecurring = {
    inflow_streams: res.data.inflow_streams.map((s) => normalizeStream(s)),
    outflow_streams: res.data.outflow_streams.map((s) => normalizeStream(s)),
  };
  return { data, ...optionalRequestId(res.data.request_id) };
}

export async function fetchHoldings(
  accessToken: string,
  accountIds?: string[],
  options?: PlaidAdapterOptions,
): Promise<{ data: NormalizedHoldings; requestId?: string }> {
  const client = clientOf(options);
  const req: InvestmentsHoldingsGetRequest = { access_token: accessToken };
  if (accountIds && accountIds.length > 0) {
    req.options = { account_ids: accountIds };
  }
  const res = await client.investmentsHoldingsGet(req, READ_OPTIONS);
  const data: NormalizedHoldings = {
    accounts: res.data.accounts.map((a) => normalizeInvestmentAccount(a)),
    holdings: res.data.holdings.map((h) => normalizeHolding(h)),
    securities: res.data.securities.map((s) => normalizeSecurity(s)),
  };
  return { data, ...optionalRequestId(res.data.request_id) };
}

export interface FetchInvestmentTransactionsOptions {
  startDate: string;
  endDate: string;
  accountIds?: string[];
  /** Called before each page fetch so an effective-policy recheck can abort. */
  beforeRequest?: () => Promise<void> | void;
  /** Overrides for test-only time control. */
  deadline?: DeadlineControls;
}

export async function fetchInvestmentTransactions(
  accessToken: string,
  opts: FetchInvestmentTransactionsOptions,
  options?: PlaidAdapterOptions,
): Promise<{ data: NormalizedInvestmentTransactions; requestId?: string }> {
  const client = clientOf(options);
  const deadline = new Deadline(INVESTMENT_MAX_MS, opts.deadline);

  // offset is the number of rows actually received so far; it advances by the
  // returned row count, never by a fixed page size, so short pages do not skip
  // records.
  let offset = 0;
  let pages = 0;
  let consumed = 0; // cumulative raw UTF-8 bytes of page bodies
  let declaredTotal: number | undefined;
  let lastRequestId: string | undefined;

  const transactions: NormalizedInvestmentTransaction[] = [];
  const securities = new Map<string, NormalizedSecurity>();
  const accounts = new Map<string, NormalizedInvestmentAccount>();

  for (;;) {
    deadline.ensure();
    if (declaredTotal !== undefined && offset >= declaredTotal) break;
    if (pages >= INVESTMENT_MAX_PAGES) {
      throw limitExceeded("Investment transactions exceeded the page cap");
    }

    try {
      if (opts.beforeRequest !== undefined) {
        await raceWithDeadline(deadline, opts.beforeRequest);
        deadline.ensure();
      }

      const reqOptions: InvestmentsTransactionsGetRequest["options"] = {
        count: INVESTMENT_PAGE_COUNT,
        offset,
      };
      if (opts.accountIds && opts.accountIds.length > 0) {
        reqOptions.account_ids = opts.accountIds;
      }
      const req: InvestmentsTransactionsGetRequest = {
        access_token: accessToken,
        start_date: opts.startDate,
        end_date: opts.endDate,
        options: reqOptions,
      };

      const res = await callWithDeadline(deadline, async (signal) => {
        const remainingMs = deadline.remaining();
        return client.investmentsTransactionsGet(req, {
          responseType: "text" as const,
          transformResponse: [identityTransform],
          timeout: Math.max(0, remainingMs),
          maxContentLength: INVESTMENT_MAX_BYTES - consumed,
          signal,
        });
      });
      deadline.ensure("Investment transactions exceeded the time budget");

      pages += 1;
      const raw = asRawText(res.data);
      const bytes = Buffer.byteLength(raw, "utf8");
      consumed += bytes;
      if (consumed > INVESTMENT_MAX_BYTES) {
        throw limitExceeded("Investment transactions exceeded the cumulative payload cap");
      }

      const page = parseInvestmentPage(raw);
      if (declaredTotal === undefined) {
        declaredTotal = page.total;
      } else if (page.total !== declaredTotal) {
        throw invalidResponse("total_investment_transactions changed between pages");
      }
      if (page.requestId !== undefined) lastRequestId = page.requestId;

      const rows = page.rows as InvestmentTransaction[];
      offset += rows.length;
      if (offset > INVESTMENT_MAX_RECORDS) {
        throw limitExceeded("Investment transactions exceeded the record cap");
      }
      if (offset > declaredTotal) {
        throw invalidResponse("Investment transactions exceeded the provider-declared total");
      }
      if (rows.length === 0 && offset < declaredTotal) {
        throw noProgress();
      }

      for (const row of rows) {
        transactions.push(normalizeInvestmentTransaction(row));
      }
      for (const security of page.securities as Security[]) {
        const normalized = normalizeSecurity(security);
        securities.set(normalized.security_id, normalized);
      }
      for (const investmentAccount of page.accounts as InvestmentAccount[]) {
        const normalized = normalizeInvestmentAccount(investmentAccount);
        accounts.set(normalized.account_id, normalized);
      }
    } catch (error) {
      if (deadline.expired()) {
        throw limitExceeded("Investment transactions exceeded the time budget");
      }
      if (isTransportLimitError(error)) {
        throw limitExceeded("Investment transactions transport was truncated or cancelled");
      }
      throw error;
    }
  }

  const data: NormalizedInvestmentTransactions = {
    accounts: [...accounts.values()],
    investment_transactions: transactions,
    securities: [...securities.values()],
  };
  return { data, ...optionalRequestId(lastRequestId) };
}

export async function listStatements(
  accessToken: string,
  options?: PlaidAdapterOptions,
): Promise<{ data: NormalizedStatements; requestId?: string }> {
  const client = clientOf(options);
  const req: StatementsListRequest = { access_token: accessToken };
  const res = await client.statementsList(req, READ_OPTIONS);
  const data: NormalizedStatements = {
    institution_id: res.data.institution_id,
    institution_name: res.data.institution_name,
    accounts: res.data.accounts.map((a) => normalizeStatementAccount(a)),
  };
  return { data, ...optionalRequestId(res.data.request_id) };
}

export async function downloadStatement(
  accessToken: string,
  statementId: string,
  options?: PlaidAdapterOptions,
): Promise<{ buffer: Buffer; requestId?: string }> {
  const client = clientOf(options);
  const req: StatementsDownloadRequest = {
    access_token: accessToken,
    statement_id: statementId,
  };
  const { buffer, requestId } = await fetchPdf((pdfOptions) =>
    client.statementsDownload(req, pdfOptions),
  );
  return requestId === undefined ? { buffer } : { buffer, requestId };
}

export async function refreshStatements(
  accessToken: string,
  startDate: string,
  endDate: string,
  options?: PlaidAdapterOptions,
): Promise<{ requestId?: string }> {
  const client = clientOf(options);
  const req: StatementsRefreshRequest = {
    access_token: accessToken,
    start_date: startDate,
    end_date: endDate,
  };
  const res = await client.statementsRefresh(req, READ_OPTIONS);
  return optionalRequestId(res.data.request_id);
}

export async function refreshTransactions(
  accessToken: string,
  options?: PlaidAdapterOptions,
): Promise<{ requestId?: string }> {
  const client = clientOf(options);
  const req: TransactionsRefreshRequest = { access_token: accessToken };
  const res = await client.transactionsRefresh(req, READ_OPTIONS);
  return optionalRequestId(res.data.request_id);
}

export async function refreshInvestments(
  accessToken: string,
  options?: PlaidAdapterOptions,
): Promise<{ requestId?: string }> {
  const client = clientOf(options);
  const req: InvestmentsRefreshRequest = { access_token: accessToken };
  const res = await client.investmentsRefresh(req, READ_OPTIONS);
  return optionalRequestId(res.data.request_id);
}

/**
 * Internal handle for a created/refreshed Asset Report. `reportId` and the
 * optional `requestId` are public readonly data; the `asset_report_token` is a
 * private field that must be read via `getToken()` so it never leaks into
 * JSON/serialized output.
 */
export class AssetReportHandle {
  readonly reportId: string;
  declare readonly requestId?: string;

  #token: string;

  constructor(args: { reportId: string; token: string; requestId?: string }) {
    this.reportId = args.reportId;
    this.#token = args.token;
    if (args.requestId !== undefined) {
      this.requestId = args.requestId;
    }
  }

  getToken(): string {
    return this.#token;
  }

  toJSON(): { reportId: string; requestId?: string } {
    return {
      reportId: this.reportId,
      ...(this.requestId !== undefined ? { requestId: this.requestId } : {}),
    };
  }
}

export async function createAssetReport(
  accessToken: string,
  daysRequested: number,
  options?: PlaidAdapterOptions,
): Promise<AssetReportHandle> {
  const client = clientOf(options);
  const req: AssetReportCreateRequest = {
    access_tokens: [accessToken],
    days_requested: daysRequested,
  };
  const res = await client.assetReportCreate(req, READ_OPTIONS);
  return new AssetReportHandle({
    reportId: res.data.asset_report_id,
    token: res.data.asset_report_token,
    ...optionalRequestId(res.data.request_id),
  });
}

export async function getAssetReport(
  reportToken: string,
  options?: PlaidAdapterOptions,
): Promise<{ data: NormalizedAssetReport; requestId?: string }> {
  const client = clientOf(options);
  const req: AssetReportGetRequest = { asset_report_token: reportToken };
  const res = await client.assetReportGet(req, READ_OPTIONS);
  return {
    data: normalizeAssetReport(res.data.report),
    ...optionalRequestId(res.data.request_id),
  };
}

export async function downloadAssetReport(
  reportToken: string,
  options?: PlaidAdapterOptions,
): Promise<{ buffer: Buffer; requestId?: string }> {
  const client = clientOf(options);
  const req: AssetReportPDFGetRequest = { asset_report_token: reportToken };
  const { buffer, requestId } = await fetchPdf((pdfOptions) =>
    client.assetReportPdfGet(req, pdfOptions),
  );
  return requestId === undefined ? { buffer } : { buffer, requestId };
}

export async function refreshAssetReport(
  reportToken: string,
  daysRequested: number,
  options?: PlaidAdapterOptions,
): Promise<AssetReportHandle> {
  const client = clientOf(options);
  const req: AssetReportRefreshRequest = {
    asset_report_token: reportToken,
    days_requested: daysRequested,
  };
  const res = await client.assetReportRefresh(req, READ_OPTIONS);
  return new AssetReportHandle({
    reportId: res.data.asset_report_id,
    token: res.data.asset_report_token,
    ...optionalRequestId(res.data.request_id),
  });
}

export async function removeAssetReport(
  reportToken: string,
  options?: PlaidAdapterOptions,
): Promise<{ requestId?: string }> {
  const client = clientOf(options);
  const req: AssetReportRemoveRequest = { asset_report_token: reportToken };
  const timeout =
    options?.timeoutMs === undefined
      ? AXIOS_TIMEOUT_MS
      : Math.max(1, Math.min(AXIOS_TIMEOUT_MS, options.timeoutMs));
  const requestOptions = {
    ...READ_OPTIONS,
    timeout,
    ...(options?.signal ? { signal: options.signal } : {}),
  };
  const res = await client.assetReportRemove(req, requestOptions);
  if (res.data.removed !== true) {
    throw invalidResponse("Plaid reported the asset report was not removed");
  }
  return optionalRequestId(res.data.request_id);
}

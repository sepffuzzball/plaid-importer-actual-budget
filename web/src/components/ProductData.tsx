// What a connection's enabled products can fetch, each fetch a separate,
// acknowledged click. Results are read-only: only Transactions (through the
// existing Sync) ever writes to Actual. Nothing here runs on render, in an
// effect or in a retry loop, and nothing is polled: a pending request stays
// pending until the person checks again.

import { useState, type ReactNode } from "react";
import { FiDownload, FiPlay, FiRefreshCw, FiSearch, FiShield, FiTrash2 } from "react-icons/fi";
import {
  api,
  ApiError,
  isFreeAction,
  type ActionParams,
  type ActionResponse,
  type BinaryAction,
  type ItemProductsView,
  type JsonAction,
  type ProductAction,
  type ProductCatalogItem,
  type ProductFlags,
  type ProductId,
} from "../api";
import { errorText } from "../errors";
import { useI18n, type I18n } from "../i18n";
import { Notice } from "./layout";
import { Chip } from "./marks";
import { costNote, isoMinusDays, missingDependencies, productLabel, rangeProblem, todayIso, type RequestGuard } from "./ProductControls";

// ── pure helpers (unit-tested in products.test.ts) ─────────────────────────

/** Which product an action belongs to, for its gate and its cost note. */
export const ACTION_PRODUCT: Record<ProductAction, ProductId | null> = {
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
  assets_remove: "assets",
  consent_check: null,
};

export type Outcome =
  | { kind: "fresh" | "pending" | "unconfirmed"; res: ActionResponse }
  | { kind: "failure"; failure: Failure };

export type Failure = {
  kind: "pending" | "rateLimited" | "busy" | "unconfirmed" | "error";
  code: string;
  retryAfterSeconds?: number;
  requestId?: string;
  upstreamCode?: string;
};

/** A successful answer: fresh data, an accepted request still pending, or an uncertain paid call. */
export function classifyResponse(res: ActionResponse): "fresh" | "pending" | "unconfirmed" {
  if (res.state === "unconfirmed") return "unconfirmed";
  if (res.accepted === true || res.state === "requested") return "pending";
  return "fresh";
}

/**
 * A failed answer, sorted into what the person can do next. None of these
 * retry on their own. Codes are the product service's: `product_action_busy`
 * (429, another action holds the slot), `product_policy_busy` (409, a sync or
 * policy edit), `rate_limited` (429), `unconfirmed_action` (409, an earlier
 * paid call must be acknowledged first). Busy is checked before the 429 rule.
 */
export function classifyError(e: unknown): Failure {
  if (!(e instanceof ApiError)) return { kind: "error", code: "network" };
  const d = e.detail;
  const base = {
    code: e.code,
    ...(d.requestId ? { requestId: d.requestId } : {}),
    ...(d.upstreamCode ? { upstreamCode: d.upstreamCode } : {}),
    ...(d.retryAfterSeconds ? { retryAfterSeconds: d.retryAfterSeconds } : {}),
  };
  if (d.upstreamCode === "PRODUCT_NOT_READY") return { kind: "pending", ...base };
  if (e.code === "product_action_busy" || e.code === "product_policy_busy") return { kind: "busy", ...base };
  if (e.code === "unconfirmed_action") return { kind: "unconfirmed", ...base };
  if (e.code === "rate_limited" || e.status === 429) return { kind: "rateLimited", ...base };
  return { kind: "error", ...base };
}

/**
 * Whether the local item view (ledger, reports) should be re-read after an
 * answer: anything uncertain, blocked by the ledger, or touching reports.
 * This is the free local GET, never a provider retry.
 */
export function needsLedgerRefresh(action: ProductAction, outcome: Outcome): boolean {
  if (action.startsWith("assets_")) return true;
  if (outcome.kind === "unconfirmed") return true;
  return outcome.kind === "failure" && (outcome.failure.kind === "unconfirmed" || outcome.failure.kind === "busy");
}

/**
 * Report actions take the LOCAL report row id (`AssetReportDto.id`); Plaid's
 * `reportId` is only ever shown as a label.
 */
export const reportParams = (report: { id: string }, extra: { daysRequested?: number } = {}): ActionParams => ({ reportId: report.id, ...extra });

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object").map((x) => x as Obj) : []);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const currencyOf = (o: Obj) => str(o.iso_currency_code) ?? str(o.unofficial_currency_code);

type AccountName = Map<string, string>;
function accountNames(data: unknown): AccountName {
  const m = new Map<string, string>();
  for (const a of arr(obj(data).accounts)) {
    const id = str(a.account_id);
    if (!id) continue;
    const mask = str(a.mask) ?? str(a.account_mask);
    m.set(id, `${str(a.name) ?? str(a.account_name) ?? id}${mask ? ` ····${mask}` : ""}`);
  }
  return m;
}
const nameOf = (names: AccountName, id: unknown) => (str(id) ? (names.get(str(id)!) ?? str(id)!) : "—");

export type LiabilityRow = {
  account: string;
  kind: "credit" | "mortgage" | "student";
  apr: number | null;
  minimumPayment: number | null;
  interest: number | null;
  nextDue: string | null;
  lastStatementBalance: number | null;
  currency: string | null;
};

export function liabilityRows(data: unknown): LiabilityRow[] {
  const names = accountNames(data);
  const currencies = new Map(arr(obj(data).accounts).map((a) => [str(a.account_id) ?? "", currencyOf(obj(a.balances))]));
  const l = obj(obj(data).liabilities);
  const cur = (id: unknown) => currencies.get(str(id) ?? "") ?? null;
  return [
    ...arr(l.credit).map((c): LiabilityRow => {
      const aprs = arr(c.aprs);
      const purchase = aprs.find((a) => a.apr_type === "purchase_apr") ?? aprs[0];
      const interest = aprs.reduce<number | null>((sum, a) => (numOrNull(a.interest_charge_amount) === null ? sum : (sum ?? 0) + (a.interest_charge_amount as number)), null);
      return {
        account: nameOf(names, c.account_id),
        kind: "credit",
        apr: purchase ? numOrNull(purchase.apr_percentage) : null,
        minimumPayment: numOrNull(c.minimum_payment_amount),
        interest,
        nextDue: str(c.next_payment_due_date),
        lastStatementBalance: numOrNull(c.last_statement_balance),
        currency: cur(c.account_id),
      };
    }),
    ...arr(l.mortgage).map(
      (m): LiabilityRow => ({
        account: nameOf(names, m.account_id),
        kind: "mortgage",
        apr: numOrNull(obj(m.interest_rate).percentage),
        minimumPayment: numOrNull(m.next_monthly_payment),
        interest: numOrNull(m.ytd_interest_paid),
        nextDue: str(m.next_payment_due_date),
        lastStatementBalance: null,
        currency: cur(m.account_id),
      }),
    ),
    ...arr(l.student).map(
      (s): LiabilityRow => ({
        account: str(s.loan_name) ?? nameOf(names, s.account_id),
        kind: "student",
        apr: numOrNull(s.interest_rate_percentage),
        minimumPayment: numOrNull(s.minimum_payment_amount),
        interest: numOrNull(s.outstanding_interest_amount),
        nextDue: str(s.next_payment_due_date),
        lastStatementBalance: numOrNull(s.last_statement_balance),
        currency: cur(s.account_id),
      }),
    ),
  ];
}

export type BalanceRow = { account: string; current: number | null; available: number | null; limit: number | null; currency: string | null };
export function balanceRows(data: unknown): BalanceRow[] {
  return arr(obj(data).accounts).map((a) => {
    const b = obj(a.balances);
    const mask = str(a.mask);
    return {
      account: `${str(a.name) ?? str(a.account_id) ?? "—"}${mask ? ` ····${mask}` : ""}`,
      current: numOrNull(b.current),
      available: numOrNull(b.available),
      limit: numOrNull(b.limit),
      currency: currencyOf(b),
    };
  });
}

export type RecurringRow = { direction: "inflow" | "outflow"; description: string; account: string; frequency: string; amount: number | null; currency: string | null; next: string | null; last: string | null; active: boolean };
export function recurringRows(data: unknown, accounts: AccountName = new Map()): RecurringRow[] {
  const d = obj(data);
  const row = (direction: RecurringRow["direction"]) => (s: Obj): RecurringRow => {
    const avg = obj(s.average_amount);
    return {
      direction,
      description: str(s.merchant_name) ?? str(s.description) ?? "—",
      account: nameOf(accounts, s.account_id),
      frequency: str(s.frequency) ?? "UNKNOWN",
      amount: numOrNull(avg.amount),
      currency: currencyOf(avg),
      next: str(s.predicted_next_date),
      last: str(s.last_date),
      active: s.is_active === true,
    };
  };
  return [...arr(d.inflow_streams).map(row("inflow")), ...arr(d.outflow_streams).map(row("outflow"))];
}

export type HoldingRow = { account: string; security: string; ticker: string | null; quantity: number | null; price: number | null; value: number | null; costBasis: number | null; currency: string | null };
export function holdingRows(data: unknown): HoldingRow[] {
  const d = obj(data);
  const names = accountNames(data);
  const securities = new Map(arr(d.securities).map((s) => [str(s.security_id) ?? "", s]));
  return arr(d.holdings).map((h) => {
    const s = securities.get(str(h.security_id) ?? "") ?? {};
    return {
      account: nameOf(names, h.account_id),
      security: str(s.name) ?? str(h.security_id) ?? "—",
      ticker: str(s.ticker_symbol),
      quantity: numOrNull(h.quantity),
      price: numOrNull(h.institution_price),
      value: numOrNull(h.institution_value),
      costBasis: numOrNull(h.cost_basis),
      currency: currencyOf(h),
    };
  });
}

export type InvestmentTxRow = { date: string; account: string; name: string; security: string | null; type: string; quantity: number | null; price: number | null; amount: number | null; fees: number | null; currency: string | null };
export function investmentTxRows(data: unknown): InvestmentTxRow[] {
  const d = obj(data);
  const names = accountNames(data);
  const securities = new Map(arr(d.securities).map((s) => [str(s.security_id) ?? "", s]));
  return arr(d.investment_transactions).map((x) => {
    const s = securities.get(str(x.security_id) ?? "");
    return {
      date: str(x.date) ?? "—",
      account: nameOf(names, x.account_id),
      name: str(x.name) ?? "—",
      security: s ? (str(s.ticker_symbol) ?? str(s.name)) : null,
      type: [str(x.type), str(x.subtype)].filter(Boolean).join(" · "),
      quantity: numOrNull(x.quantity),
      price: numOrNull(x.price),
      amount: numOrNull(x.amount),
      fees: numOrNull(x.fees),
      currency: currencyOf(x),
    };
  });
}

export type StatementRow = { statementId: string; account: string; period: string; posted: string | null };
export function statementRows(data: unknown): StatementRow[] {
  return arr(obj(data).accounts).flatMap((a) => {
    const mask = str(a.account_mask);
    const account = `${str(a.account_name) ?? str(a.account_id) ?? "—"}${mask ? ` ····${mask}` : ""}`;
    return arr(a.statements)
      .filter((s) => str(s.statement_id))
      .map((s) => ({
        statementId: str(s.statement_id)!,
        account,
        period: typeof s.year === "number" && typeof s.month === "number" ? `${s.year}-${String(s.month).padStart(2, "0")}` : "—",
        posted: str(s.date_posted),
      }));
  });
}

/**
 * Every provider row of a transaction preview, as delivered: source ids, the raw
 * Plaid amount (positive is money out) and the cents the importer would write
 * to Actual. Nothing is filtered, merged or written.
 */
export type PreviewRow = { transactionId: string; accountId: string; account: string; date: string; authorizedDate: string | null; name: string; pending: boolean; plaidAmount: number | null; actualCents: number | null; currency: string | null };
export function previewRows(data: unknown): PreviewRow[] {
  const names = accountNames(data);
  return arr(obj(data).transactions).map((x) => ({
    transactionId: str(x.transaction_id) ?? "—",
    accountId: str(x.account_id) ?? "—",
    account: nameOf(names, x.account_id),
    date: str(x.date) ?? "—",
    authorizedDate: str(x.authorized_date),
    name: str(x.merchant_name) ?? str(x.name) ?? "—",
    pending: x.pending === true,
    plaidAmount: numOrNull(x.amount),
    actualCents: numOrNull(x.actualAmountCents),
    currency: currencyOf(x),
  }));
}

export type AssetAccountRow = { institution: string; account: string; daysAvailable: number | null; current: number | null; available: number | null; currency: string | null };
export function assetAccountRows(data: unknown): AssetAccountRow[] {
  const report = obj(obj(data).report ?? data);
  return arr(report.items).flatMap((item) =>
    arr(item.accounts).map((a) => {
      const b = obj(a.balances);
      const mask = str(a.mask);
      return {
        institution: str(item.institution_name) ?? "—",
        account: `${str(a.name) ?? str(a.account_id) ?? "—"}${mask ? ` ····${mask}` : ""}`,
        daysAvailable: numOrNull(a.days_available),
        current: numOrNull(b.current),
        available: numOrNull(b.available),
        currency: currencyOf(b),
      };
    }),
  );
}

/**
 * Hands a downloaded file to the browser and lets go of it at once: an object
 * URL that is revoked right after the click, never cached or stored.
 */
export function saveBlob(
  blob: Blob,
  filename: string,
  env: { createUrl: (b: Blob) => string; revokeUrl: (u: string) => void; click: (href: string, name: string) => void; later: (fn: () => void) => void } = browserEnv(),
): void {
  const url = env.createUrl(blob);
  try {
    env.click(url, filename);
  } finally {
    env.later(() => env.revokeUrl(url));
  }
}

function browserEnv() {
  return {
    createUrl: (b: Blob) => URL.createObjectURL(b),
    revokeUrl: (u: string) => URL.revokeObjectURL(u),
    click: (href: string, name: string) => {
      const a = document.createElement("a");
      a.href = href;
      a.download = name;
      a.rel = "noopener";
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
    },
    later: (fn: () => void) => void setTimeout(fn, 0),
  };
}

// ── view ───────────────────────────────────────────────────────────────────

type Props = {
  itemId: string;
  view: ItemProductsView;
  catalog: readonly ProductCatalogItem[];
  effective: ProductFlags;
  removed: boolean;
  disabled: boolean;
  guard: RequestGuard;
  onReload: () => Promise<void>;
  /** After a report is removed; a cleanup-only bank re-reads the connection list. */
  onReportRemoved?: () => Promise<void>;
};

export function ProductData(props: Props) {
  const { t } = useI18n();
  const [results, setResults] = useState<Partial<Record<string, Outcome>>>({});
  const [running, setRunning] = useState<string | null>(null);
  const label = (id: ProductId) => productLabel(t, id, props.catalog.find((c) => c.id === id)?.label);

  /** Asks before any provider call; only the consent metadata check is free. */
  function confirmCost(action: ProductAction): boolean {
    // Removal is cleanup with its own confirmation; the body still carries confirmCost.
    if (isFreeAction(action) || action === "assets_remove") return true;
    const product = ACTION_PRODUCT[action];
    const entry = product ? props.catalog.find((c) => c.id === product) : undefined;
    const note = costNote(t, entry) ?? t("products.cost.generic");
    return window.confirm(t("products.action.confirm", { action: t(`products.action.${action}`), cost: note }));
  }

  /** Shows an answer, then re-reads the local ledger when it calls for it (never a paid retry). */
  async function settle(action: ProductAction, key: string, outcome: Outcome | null, ticket: number) {
    if (!props.guard.isCurrent(ticket)) return;
    setResults((r) => {
      const next = { ...r };
      if (outcome) next[key] = outcome;
      else delete next[key];
      return next;
    });
    if (outcome && needsLedgerRefresh(action, outcome)) await props.onReload();
    if (action === "assets_remove" && outcome?.kind === "fresh") await props.onReportRemoved?.();
  }

  async function run(action: JsonAction, params: ActionParams = {}, key: string = action) {
    if (!confirmCost(action)) return;
    const ticket = props.guard.begin();
    setRunning(key);
    try {
      const res = await api.productAction(props.itemId, action, params);
      await settle(action, key, { kind: classifyResponse(res), res }, ticket);
    } catch (e) {
      await settle(action, key, { kind: "failure", failure: classifyError(e) }, ticket);
    } finally {
      setRunning(null);
    }
  }

  /** A 200 PDF downloads; a JSON answer (still preparing, or uncertain) is shown instead. */
  async function download(action: BinaryAction, params: ActionParams, key: string, fallbackName: string) {
    if (!confirmCost(action)) return;
    const ticket = props.guard.begin();
    setRunning(key);
    try {
      const out = await api.productDownload(props.itemId, action, params);
      if (out.kind === "file") {
        if (!props.guard.isCurrent(ticket)) return;
        saveBlob(out.blob, out.filename ?? fallbackName);
        await settle(action, key, null, ticket);
      } else {
        await settle(action, key, { kind: classifyResponse(out.res), res: out.res }, ticket);
      }
    } catch (e) {
      await settle(action, key, { kind: "failure", failure: classifyError(e) }, ticket);
    } finally {
      setRunning(null);
    }
  }

  async function acknowledge(attemptId: string) {
    if (!window.confirm(t("products.attempt.confirm"))) return;
    const ticket = props.guard.begin();
    setRunning(`ack:${attemptId}`);
    try {
      await api.acknowledgeAttempt(props.itemId, attemptId);
      if (props.guard.isCurrent(ticket)) await props.onReload();
    } catch (e) {
      if (props.guard.isCurrent(ticket)) setResults((r) => ({ ...r, [`ack:${attemptId}`]: { kind: "failure", failure: classifyError(e) } }));
    } finally {
      setRunning(null);
    }
  }

  const ctx: SectionCtx = { props, results, running, run, download, label };
  const unconfirmed = props.view.attempts.filter((a) => a.state === "unconfirmed");

  return (
    <div className="product-data">
      {!props.removed && (
        <>
          <h4>{t("products.data.title")}</h4>
          <p className="muted small">{t("products.data.help")}</p>
        </>
      )}

      {unconfirmed.length > 0 && (
        <Notice tone="warn">
          <span>{t("products.attempt.help")}</span>
          <ul className="product-attempts">
            {unconfirmed.map((a) => (
              <li key={a.id}>
                <span>
                  {t(`products.action.${a.action}`)} · <span className="mono small">{a.requestId ?? a.id}</span>
                </span>
                <button type="button" className="text-button" disabled={running !== null} onClick={() => void acknowledge(a.id)}>
                  {t("products.attempt.ack")}
                </button>
                <ResultNotice outcome={results[`ack:${a.id}`]} />
              </li>
            ))}
          </ul>
        </Notice>
      )}

      {props.removed ? (
        <>
          <Notice tone="warn">{t("products.removedReports")}</Notice>
          <ReportCleanup ctx={ctx} />
        </>
      ) : (
        <>
          <div className="button-row start">
            <ActionButton ctx={ctx} action="consent_check" icon={<FiShield aria-hidden="true" />} />
          </div>
          <ResultView ctx={ctx} actionKey="consent_check" />

          <Section ctx={ctx} product="transactions" note={t("products.transactions.note")}>
            <RangeAction ctx={ctx} action="transactions_preview" limit={{ maxDays: 365 }} defaultDays={30} icon={<FiSearch aria-hidden="true" />} />
          </Section>
          <Section ctx={ctx} product="liabilities">
            <ActionButton ctx={ctx} action="liabilities_get" />
            <ResultView ctx={ctx} actionKey="liabilities_get" />
          </Section>
          <Section ctx={ctx} product="balance" note={t("products.balance.note")}>
            <ActionButton ctx={ctx} action="balance_get" />
            <ResultView ctx={ctx} actionKey="balance_get" />
          </Section>
          <Section ctx={ctx} product="recurring_transactions" note={t("products.recurring.note")}>
            <ActionButton ctx={ctx} action="recurring_get" />
            <ResultView ctx={ctx} actionKey="recurring_get" />
          </Section>
          <Section ctx={ctx} product="investments">
            <ActionButton ctx={ctx} action="investments_holdings_get" />
            <ResultView ctx={ctx} actionKey="investments_holdings_get" />
            <RangeAction ctx={ctx} action="investments_transactions_get" limit={{ maxDays: 365 }} defaultDays={90} />
          </Section>
          <StatementsSection ctx={ctx} />
          <Section ctx={ctx} product="transactions_refresh" note={t("products.transactionsRefresh.note")}>
            <ActionButton ctx={ctx} action="transactions_refresh" icon={<FiRefreshCw aria-hidden="true" />} />
            <ResultView ctx={ctx} actionKey="transactions_refresh" />
          </Section>
          <Section ctx={ctx} product="investments_refresh" note={t("products.investmentsRefresh.note")}>
            <ActionButton ctx={ctx} action="investments_refresh" icon={<FiRefreshCw aria-hidden="true" />} />
            <ResultView ctx={ctx} actionKey="investments_refresh" />
          </Section>
          {props.effective.assets ? (
            <AssetsSection ctx={ctx} />
          ) : (
            <>
              <Section ctx={ctx} product="assets" note={t("products.assets.note")}>
                {null}
              </Section>
              {/* Reports outlive the product switch: cleanup stays available. */}
              {props.view.reports.length > 0 && <ReportCleanup ctx={ctx} />}
            </>
          )}
        </>
      )}
    </div>
  );
}

type SectionCtx = {
  props: Props;
  results: Partial<Record<string, Outcome>>;
  running: string | null;
  run: (action: JsonAction, params?: ActionParams, key?: string) => Promise<void>;
  download: (action: BinaryAction, params: ActionParams, key: string, fallbackName: string) => Promise<void>;
  label: (id: ProductId) => string;
};

/** A product's block: its actions when effective, otherwise why it is unavailable. */
function Section({ ctx, product, note, children }: { ctx: SectionCtx; product: ProductId; note?: string; children: ReactNode }) {
  const { t } = useI18n();
  const on = ctx.props.effective[product];
  const missing = missingDependencies(product, ctx.props.effective, ctx.props.catalog);
  return (
    <section className={`product-section${on ? "" : " off"}`} aria-label={ctx.label(product)}>
      <div className="product-section-head">
        <h5>{ctx.label(product)}</h5>
        {!on && <Chip tone="warn">{missing.length > 0 ? t("products.needsFirst", { deps: missing.map(ctx.label).join(", ") }) : t("products.unavailable")}</Chip>}
      </div>
      {note && <p className="muted small">{note}</p>}
      {on ? children : <p className="muted small">{t("products.unavailableHelp")}</p>}
    </section>
  );
}

function ActionButton({ ctx, action, params, actionKey, icon, label }: { ctx: SectionCtx; action: JsonAction; params?: ActionParams; actionKey?: string; icon?: ReactNode; label?: string }) {
  const { t } = useI18n();
  const key = actionKey ?? action;
  const free = isFreeAction(action);
  return (
    <button type="button" className="secondary" disabled={ctx.running !== null || ctx.props.disabled} onClick={() => void ctx.run(action, params ?? {}, key)}>
      {ctx.running === key ? <FiRefreshCw aria-hidden="true" className="spin" /> : (icon ?? <FiPlay aria-hidden="true" />)}
      {label ?? t(`products.action.${action}`)}
      {!free && <span className="cost-tag">{t("products.paid")}</span>}
    </button>
  );
}

function RangeAction({ ctx, action, limit, defaultDays, icon }: { ctx: SectionCtx; action: JsonAction; limit: { maxDays: number } | { maxMonths: number }; defaultDays: number; icon?: ReactNode }) {
  const { t } = useI18n();
  const today = todayIso();
  const [start, setStart] = useState(isoMinusDays(today, defaultDays));
  const [end, setEnd] = useState(today);
  const problem = rangeProblem(start, end, limit, today);
  return (
    <>
      <div className="product-inline-form">
        <label>
          {t("products.range.start")}
          <input type="date" value={start} max={today} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label>
          {t("products.range.end")}
          <input type="date" value={end} max={today} onChange={(e) => setEnd(e.target.value)} />
        </label>
        <button
          type="button"
          className="secondary"
          disabled={problem !== null || ctx.running !== null || ctx.props.disabled}
          onClick={() => void ctx.run(action, { startDate: start, endDate: end })}
        >
          {ctx.running === action ? <FiRefreshCw aria-hidden="true" className="spin" /> : (icon ?? <FiPlay aria-hidden="true" />)}
          {t(`products.action.${action}`)}
          <span className="cost-tag">{t("products.paid")}</span>
        </button>
      </div>
      {problem && <p className="field-hint error-text">{t(problem, "maxDays" in limit ? { days: limit.maxDays } : { months: limit.maxMonths })}</p>}
      <ResultView ctx={ctx} actionKey={action} />
    </>
  );
}

function StatementsSection({ ctx }: { ctx: SectionCtx }) {
  const { t } = useI18n();
  const listed = ctx.results.statements_list;
  const rows = listed && listed.kind !== "failure" ? statementRows(listed.res.data) : [];
  return (
    <Section ctx={ctx} product="statements" note={t("products.statements.note")}>
      <div className="button-row start">
        <ActionButton ctx={ctx} action="statements_list" />
      </div>
      <ResultView ctx={ctx} actionKey="statements_list" hideTable />
      {listed && listed.kind !== "failure" && (
        <div className="table-scroll product-scroll">
          {rows.length === 0 ? (
            <p className="muted small">{t("products.empty")}</p>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">{t("products.col.account")}</th>
                  <th scope="col">{t("products.col.period")}</th>
                  <th scope="col">{t("products.col.posted")}</th>
                  <th scope="col">
                    <span className="visually-hidden">{t("products.action.statements_download")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const key = `statements_download:${r.statementId}`;
                  return (
                    <tr key={r.statementId}>
                      <td>{r.account}</td>
                      <td className="mono">{r.period}</td>
                      <td className="mono">{r.posted ?? "—"}</td>
                      <td>
                        <button
                          type="button"
                          className="text-button"
                          disabled={ctx.running !== null || ctx.props.disabled}
                          onClick={() => void ctx.download("statements_download", { statementId: r.statementId }, key, `statement-${r.period}.pdf`)}
                        >
                          <FiDownload aria-hidden="true" /> {t("products.action.statements_download")}
                        </button>
                        <ResultNotice outcome={ctx.results[key]} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
      <RangeAction ctx={ctx} action="statements_refresh" limit={{ maxMonths: 24 }} defaultDays={365} icon={<FiRefreshCw aria-hidden="true" />} />
    </Section>
  );
}

function ReportRow({ ctx, report, children }: { ctx: SectionCtx; report: ItemProductsView["reports"][number]; children: ReactNode }) {
  const { t, dateTime } = useI18n();
  const r = report;
  return (
    <li className="row product-report">
      <span className="row-main">
        <span className="row-title">
          {/* Plaid's id is a label only; every action uses the local id. */}
          <span className="mono small" title={t("products.assets.providerId")}>
            {r.reportId}
          </span>
          <Chip tone={r.state === "ready" ? "ok" : r.state === "failed" ? "error" : r.state === "unconfirmed" ? "warn" : "info"}>{t(`products.assets.state.${r.state}`)}</Chip>
          {r.parentId && <Chip>{t("products.assets.refreshOf")}</Chip>}
        </span>
        <span className="row-secondary">{t("products.assets.created", { when: dateTime(r.createdAt) })}</span>
        {(["assets_check", "assets_refresh", "assets_remove", "assets_download"] as const).map((a) => (
          <ResultView key={a} ctx={ctx} actionKey={`${a}:${r.id}`} />
        ))}
      </span>
      <span className="button-row start">{children}</span>
    </li>
  );
}

function RemoveReportButton({ ctx, report }: { ctx: SectionCtx; report: { id: string } }) {
  const { t } = useI18n();
  const key = `assets_remove:${report.id}`;
  return (
    <button
      type="button"
      className="secondary danger-text"
      disabled={ctx.running !== null || ctx.props.disabled}
      onClick={() => {
        if (window.confirm(t("products.assets.removeConfirm"))) void ctx.run("assets_remove", reportParams(report), key);
      }}
    >
      {ctx.running === key ? <FiRefreshCw aria-hidden="true" className="spin" /> : <FiTrash2 aria-hidden="true" />}
      {t("products.action.assets_remove")}
    </button>
  );
}

/**
 * Retained reports with removal only: for a removed bank, or while Assets is
 * off. No check, download or refresh, and the global Assets switch doesn't
 * block it (the server lets cleanup through).
 */
function ReportCleanup({ ctx }: { ctx: SectionCtx }) {
  const { t } = useI18n();
  const reports = ctx.props.view.reports;
  return (
    <section className="product-section" aria-label={t("products.assets.retained")}>
      <div className="product-section-head">
        <h5>{t("products.assets.retained")}</h5>
      </div>
      {reports.length === 0 ? (
        <p className="muted small">{t("products.assets.none")}</p>
      ) : (
        <ul className="row-list">
          {reports.map((r) => (
            <ReportRow key={r.id} ctx={ctx} report={r}>
              <RemoveReportButton ctx={ctx} report={r} />
            </ReportRow>
          ))}
        </ul>
      )}
    </section>
  );
}

function AssetsSection({ ctx }: { ctx: SectionCtx }) {
  const { t } = useI18n();
  const [days, setDays] = useState("30");
  const n = Number(days);
  const daysOk = Number.isInteger(n) && n >= 1 && n <= 60;
  const reports = ctx.props.view.reports;
  const off = ctx.running !== null || ctx.props.disabled;
  return (
    <Section ctx={ctx} product="assets" note={t("products.assets.note")}>
      <div className="product-inline-form">
        <label>
          {t("products.assets.days")}
          <input type="number" className="short" min={1} max={60} step={1} value={days} onChange={(e) => setDays(e.target.value)} />
        </label>
        <button type="button" className="secondary" disabled={!daysOk || off} onClick={() => void ctx.run("assets_create", { daysRequested: n })}>
          {ctx.running === "assets_create" ? <FiRefreshCw aria-hidden="true" className="spin" /> : <FiPlay aria-hidden="true" />}
          {t("products.action.assets_create")}
          <span className="cost-tag">{t("products.paid")}</span>
        </button>
      </div>
      {!daysOk && <p className="field-hint error-text">{t("products.assets.daysRange")}</p>}
      <ResultView ctx={ctx} actionKey="assets_create" />
      {reports.length === 0 ? (
        <p className="muted small">{t("products.assets.none")}</p>
      ) : (
        <ul className="row-list">
          {reports.map((r) => (
            <ReportRow key={r.id} ctx={ctx} report={r}>
              <ActionButton ctx={ctx} action="assets_check" params={reportParams(r)} actionKey={`assets_check:${r.id}`} icon={<FiSearch aria-hidden="true" />} />
              {r.state === "ready" && (
                <button
                  type="button"
                  className="secondary"
                  disabled={off}
                  onClick={() => void ctx.download("assets_download", reportParams(r), `assets_download:${r.id}`, "asset-report.pdf")}
                >
                  {ctx.running === `assets_download:${r.id}` ? <FiRefreshCw aria-hidden="true" className="spin" /> : <FiDownload aria-hidden="true" />}
                  {t("products.action.assets_download")}
                  <span className="cost-tag">{t("products.paid")}</span>
                </button>
              )}
              {r.state === "ready" && (
                <ActionButton
                  ctx={ctx}
                  action="assets_refresh"
                  params={reportParams(r, { daysRequested: daysOk ? n : 30 })}
                  actionKey={`assets_refresh:${r.id}`}
                  icon={<FiRefreshCw aria-hidden="true" />}
                />
              )}
              <RemoveReportButton ctx={ctx} report={r} />
            </ReportRow>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** Pending, uncertain and failed answers, each worded so the next step is clear. */
function ResultNotice({ outcome, action }: { outcome: Outcome | undefined; action?: string }) {
  const { t } = useI18n();
  if (!outcome) return null;
  if (outcome.kind === "failure") {
    const f = outcome.failure;
    const ref = [f.upstreamCode, f.requestId].filter(Boolean).join(" · ");
    const text =
      f.kind === "pending"
        ? t("products.result.notReady")
        : f.kind === "rateLimited"
          ? f.retryAfterSeconds
            ? t("products.result.rateLimitedFor", { seconds: f.retryAfterSeconds })
            : t("products.result.rateLimited")
          : f.kind === "busy"
            ? t("products.result.busy")
            : f.kind === "unconfirmed"
              ? t("products.result.unconfirmed")
              : errorText(t, f.code);
    return (
      <Notice tone={f.kind === "pending" ? "info" : f.kind === "error" ? "error" : "warn"}>
        <span>{text}</span>
        {ref && <span className="mono small">{t("products.result.ref", { ref })}</span>}
      </Notice>
    );
  }
  const res = outcome.res;
  const ref = res.requestId ? t("products.result.ref", { ref: res.requestId }) : null;
  if (outcome.kind === "pending") {
    const key = `products.pending.${action ?? "generic"}`;
    const text = t(key) === key ? t("products.pending.generic") : t(key);
    return (
      <Notice>
        <span>{text}</span>
        {ref && <span className="mono small">{ref}</span>}
      </Notice>
    );
  }
  if (outcome.kind === "unconfirmed")
    return (
      <Notice tone="warn">
        <span>{t("products.result.unconfirmed")}</span>
        {ref && <span className="mono small">{ref}</span>}
      </Notice>
    );
  return null;
}

function fetchedText(at: number | string, dateTime: (ms: number) => string): string {
  if (typeof at === "number") return dateTime(at);
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? dateTime(ms) : at;
}

/** One action's latest answer: the notice, then its table, then the sanitized JSON for detail. */
function ResultView({ ctx, actionKey, hideTable }: { ctx: SectionCtx; actionKey: string; hideTable?: boolean }) {
  const { t, dateTime } = useI18n();
  const outcome = ctx.results[actionKey];
  if (!outcome) return null;
  const action = actionKey.split(":")[0] as ProductAction;
  if (outcome.kind !== "fresh") return <ResultNotice outcome={outcome} action={action} />;
  const res = outcome.res;
  return (
    <div className="product-result">
      <p className="muted small">
        {t("products.result.fetched", { when: fetchedText(res.fetchedAt, dateTime) })}
        {res.requestId && <span className="mono"> · {t("products.result.ref", { ref: res.requestId })}</span>}
      </p>
      {ACK_ONLY.has(action) ? <Notice tone="ok">{t(`products.done.${action}`)}</Notice> : !hideTable && <DataTable action={action} data={res.data} />}
      <details className="product-json">
        <summary>{t("products.result.json")}</summary>
        <pre className="mono small">{JSON.stringify(res.data, null, 2)}</pre>
      </details>
    </div>
  );
}

const ACK_ONLY: ReadonlySet<ProductAction> = new Set(["transactions_refresh", "investments_refresh", "statements_refresh", "assets_remove", "assets_refresh", "assets_create"]);

function useMoney() {
  const { lang, t } = useI18n();
  return (v: number | null, currency: string | null) => {
    if (v === null) return t("products.unknown");
    try {
      return new Intl.NumberFormat(lang, currency && /^[A-Z]{3}$/.test(currency) ? { style: "currency", currency } : { maximumFractionDigits: 2 }).format(v);
    } catch {
      return `${v}${currency ? ` ${currency}` : ""}`;
    }
  };
}

function Table({ head, rows, numeric = [] }: { head: string[]; rows: ReactNode[][]; numeric?: number[] }) {
  const { t } = useI18n();
  if (rows.length === 0) return <p className="muted small">{t("products.empty")}</p>;
  return (
    <div className="table-scroll product-scroll">
      <table className="data-table">
        <thead>
          <tr>
            {head.map((h, i) => (
              <th key={i} scope="col" className={numeric.includes(i) ? "num" : undefined}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j} className={numeric.includes(j) ? "num" : undefined}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DataTable({ action, data }: { action: ProductAction; data: unknown }) {
  const { t, num } = useI18n();
  const money = useMoney();
  const c = (k: string) => t(`products.col.${k}`);
  const pct = (v: number | null) => (v === null ? t("products.unknown") : `${num(v)}%`);
  switch (action) {
    case "liabilities_get":
      return (
        <Table
          head={[c("account"), c("type"), c("apr"), c("minPayment"), c("interest"), c("dueDate"), c("statementBalance")]}
          numeric={[2, 3, 4, 6]}
          rows={liabilityRows(data).map((r) => [r.account, t(`products.liability.${r.kind}`), pct(r.apr), money(r.minimumPayment, r.currency), money(r.interest, r.currency), r.nextDue ?? "—", money(r.lastStatementBalance, r.currency)])}
        />
      );
    case "balance_get":
      return (
        <>
          <Notice>{t("products.balance.snapshot")}</Notice>
          <Table
            head={[c("account"), c("current"), c("available"), c("limit"), c("currency")]}
            numeric={[1, 2, 3]}
            rows={balanceRows(data).map((r) => [r.account, money(r.current, r.currency), money(r.available, r.currency), money(r.limit, r.currency), r.currency ?? t("products.unknown")])}
          />
        </>
      );
    case "recurring_get":
      return (
        <Table
          head={[c("description"), c("direction"), c("frequency"), c("amount"), c("nextDate"), c("lastDate"), c("status")]}
          numeric={[3]}
          rows={recurringRows(data).map((r) => [
            r.description,
            t(`products.recurring.${r.direction}`),
            r.frequency.toLowerCase().replace(/_/g, " "),
            money(r.amount, r.currency),
            r.next ?? "—",
            r.last ?? "—",
            r.active ? t("products.recurring.active") : t("products.recurring.inactive"),
          ])}
        />
      );
    case "investments_holdings_get":
      return (
        <Table
          head={[c("security"), c("account"), c("quantity"), c("price"), c("value"), c("costBasis")]}
          numeric={[2, 3, 4, 5]}
          rows={holdingRows(data).map((r) => [
            <>
              {r.security}
              {r.ticker && <span className="muted mono small"> {r.ticker}</span>}
            </>,
            r.account,
            r.quantity === null ? "—" : num(r.quantity),
            money(r.price, r.currency),
            money(r.value, r.currency),
            money(r.costBasis, r.currency),
          ])}
        />
      );
    case "investments_transactions_get":
      return (
        <Table
          head={[c("date"), c("description"), c("security"), c("type"), c("quantity"), c("price"), c("amount"), c("fees")]}
          numeric={[4, 5, 6, 7]}
          rows={investmentTxRows(data).map((r) => [
            <span className="mono">{r.date}</span>,
            r.name,
            r.security ?? "—",
            r.type,
            r.quantity === null ? "—" : num(r.quantity),
            money(r.price, r.currency),
            money(r.amount, r.currency),
            money(r.fees, r.currency),
          ])}
        />
      );
    case "transactions_preview": {
      const rows = previewRows(data);
      const total = numOrNull(obj(data).totalTransactions);
      return (
        <>
          <Notice>{t("products.preview.notice")}</Notice>
          <p className="muted small">{t("products.preview.count", { shown: num(rows.length), total: total === null ? "—" : num(total) })}</p>
          <Table
            head={[c("date"), c("description"), c("account"), c("pending"), c("plaidAmount"), c("actualAmount"), c("transactionId"), c("accountId")]}
            numeric={[4, 5]}
            rows={rows.map((r) => [
              <span className="mono">
                {r.date}
                {r.authorizedDate && r.authorizedDate !== r.date && <span className="muted"> ({r.authorizedDate})</span>}
              </span>,
              r.name,
              r.account,
              r.pending ? t("products.yes") : t("products.no"),
              <span className="mono">{r.plaidAmount === null ? "—" : String(r.plaidAmount)}</span>,
              <span className="mono">{r.actualCents === null ? "—" : `${money(r.actualCents / 100, r.currency)} (${r.actualCents})`}</span>,
              <span className="mono small">{r.transactionId}</span>,
              <span className="mono small">{r.accountId}</span>,
            ])}
          />
        </>
      );
    }
    case "assets_check":
      return (
        <Table
          head={[c("institution"), c("account"), c("daysAvailable"), c("current"), c("available")]}
          numeric={[2, 3, 4]}
          rows={assetAccountRows(data).map((r) => [r.institution, r.account, r.daysAvailable === null ? "—" : num(r.daysAvailable), money(r.current, r.currency), money(r.available, r.currency)])}
        />
      );
    default:
      // consent_check and anything else: the sanitized JSON below carries the detail.
      return null;
  }
}

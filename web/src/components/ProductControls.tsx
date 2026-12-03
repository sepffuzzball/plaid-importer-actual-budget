// Plaid product controls: which of the nine capabilities are available
// (globally, admin), wanted (per connection), and effective (both, with their
// dependencies met), plus the Link options for a new connection.
//
// Toggles here are LOCAL desired state. Turning one on never fetches data,
// grants consent at the bank or starts billing; turning one off never cancels
// Plaid billing. Every paid call is a separate, acknowledged click.

import { useEffect, useRef, useState } from "react";
import { FiCheck, FiChevronDown, FiKey, FiLink, FiX } from "react-icons/fi";
import {
  api,
  ApiError,
  type CoreProduct,
  type ItemProductsView,
  type LinkTokenRequest,
  type ProductCatalogItem,
  type ProductFlags,
  type ProductId,
  type ProductsConfig,
  type StatementsRange,
} from "../api";
import { CORE_PRODUCTS, LINK_ADDITIONAL_CONSENT_CORES, PRODUCT_IDS } from "../../../src/products/catalog";
import { errorText } from "../errors";
import { useI18n, type I18n } from "../i18n";
import { runLinkFlow } from "../plaid";
import { Notice, type Tone } from "./layout";
import { Chip } from "./marks";
import { ProductData } from "./ProductData";

// ── pure helpers (unit-tested in products.test.ts) ─────────────────────────

export { PRODUCT_IDS, CORE_PRODUCTS };

/** A complete flag record: all nine products, every one a boolean. */
export function allFlags(on = false): ProductFlags {
  const flags = {} as ProductFlags;
  for (const id of PRODUCT_IDS) flags[id] = on;
  return flags;
}

/** Legacy default: Transactions only, every newer feature off. */
export function legacyFlags(): ProductFlags {
  return { ...allFlags(false), transactions: true };
}

/** Copies a possibly partial record into a full one; anything absent or non-boolean is off. */
export function normalizeFlags(partial: Partial<Record<string, unknown>> | null | undefined): ProductFlags {
  const flags = allFlags(false);
  for (const id of PRODUCT_IDS) if (partial?.[id] === true) flags[id] = true;
  return flags;
}

export function setFlag(flags: ProductFlags, id: ProductId, on: boolean): ProductFlags {
  return { ...normalizeFlags(flags), [id]: on };
}

/** The PUT body for global or per-connection flags: always all nine. */
export function flagsPayload(flags: ProductFlags): { enabled: ProductFlags } {
  return { enabled: normalizeFlags(flags) };
}

export const sameFlags = (a: ProductFlags, b: ProductFlags) => PRODUCT_IDS.every((id) => a[id] === b[id]);

const depsOf = (catalog: readonly ProductCatalogItem[], id: ProductId) => catalog.find((c) => c.id === id)?.dependencies ?? [];

/** Global AND per-connection, then any product whose dependency is off is off too. Mirrors the server. */
export function effectivePreview(global: ProductFlags, local: ProductFlags, catalog: readonly ProductCatalogItem[]): ProductFlags {
  const out = allFlags(false);
  for (const id of PRODUCT_IDS) out[id] = global[id] === true && local[id] === true;
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of PRODUCT_IDS) {
      if (out[id] && depsOf(catalog, id).some((d) => !out[d])) {
        out[id] = false;
        changed = true;
      }
    }
  }
  return out;
}

/** Dependencies of `id` that are not on in `flags`. */
export function missingDependencies(id: ProductId, flags: ProductFlags, catalog: readonly ProductCatalogItem[]): ProductId[] {
  return depsOf(catalog, id).filter((d) => !flags[d]);
}

/** Why a product can't be used on a connection, or null when it can. */
export function unavailableReason(
  id: ProductId,
  global: ProductFlags,
  local: ProductFlags,
  catalog: readonly ProductCatalogItem[],
): { reason: "global" } | { reason: "local" } | { reason: "dependency"; missing: ProductId[] } | null {
  if (!global[id]) return { reason: "global" };
  if (!local[id]) return { reason: "local" };
  const eff = effectivePreview(global, local, catalog);
  if (!eff[id]) return { reason: "dependency", missing: depsOf(catalog, id).filter((d) => !eff[d]) };
  return null;
}

/** Primary choices for a new Link: the five standalone cores the admin has made available. */
export function linkPrimaryOptions(global: ProductFlags): CoreProduct[] {
  return CORE_PRODUCTS.filter((p) => global[p]);
}

/** True when only Transactions is available: the original one-click Link applies. */
export const isLegacyOnly = (global: ProductFlags) => PRODUCT_IDS.every((id) => global[id] === (id === "transactions"));

export type LinkPlan = {
  primary: CoreProduct;
  enabled: ProductFlags;
  /** Cores asked for in the same Link session (transactions/liabilities/investments). */
  additionalConsent: CoreProduct[];
  /** Enabled credit extras (statements/assets) that need their own grant later. */
  grantLater: CoreProduct[];
  /** Anything beyond Transactions is a new capability: the cost acknowledgement is required. */
  needsCost: boolean;
  needsDates: boolean;
};

/**
 * What a new Link would ask for. The primary is always on; the extras are kept
 * only when the admin made them available. Transactions is never forced on: an
 * Investments-only link asks for Investments alone.
 */
export function planLink(primary: CoreProduct, extras: Iterable<ProductId>, global: ProductFlags): LinkPlan {
  const enabled = allFlags(false);
  enabled[primary] = true;
  for (const id of extras) if (global[id]) enabled[id] = true;
  const additionalConsent = LINK_ADDITIONAL_CONSENT_CORES.filter((p) => p !== primary && enabled[p]);
  const grantLater = (["statements", "assets"] as const).filter((p) => p !== primary && enabled[p]);
  const needsCost = PRODUCT_IDS.some((id) => enabled[id] && id !== "transactions");
  return { primary, enabled, additionalConsent: [...additionalConsent], grantLater: [...grantLater], needsCost, needsDates: primary === "statements" };
}

/** The /link/token body. Throws when a new capability lacks the cost acknowledgement. */
export function linkTokenBody(plan: LinkPlan, opts: { costAcknowledged: boolean; statements?: StatementsRange }): LinkTokenRequest {
  if (plan.needsCost && !opts.costAcknowledged) throw new Error("cost_ack_required");
  if (plan.needsDates && !opts.statements) throw new Error("statements_dates_required");
  return {
    primaryProduct: plan.primary,
    enabled: plan.enabled,
    ...(plan.needsDates && opts.statements ? { statements: opts.statements } : {}),
    ...(plan.needsCost ? { confirmCost: true as const } : {}),
  };
}

/**
 * The Link product a connection-level grant asks for. Cores grant themselves;
 * the add-ons ride on the consent of what they depend on; Balance needs no
 * separate Link product.
 */
export function consentTarget(id: ProductId): CoreProduct | null {
  if ((CORE_PRODUCTS as readonly string[]).includes(id)) return id as CoreProduct;
  if (id === "recurring_transactions" || id === "transactions_refresh") return "transactions";
  if (id === "investments_refresh") return "investments";
  return null;
}

/** Today's calendar date in the viewer's zone, as YYYY-MM-DD. */
export function todayIso(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

const DAY = 86_400_000;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
function isoTs(s: string): number | null {
  if (!ISO.test(s)) return null;
  const ts = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ts) && new Date(ts).toISOString().slice(0, 10) === s ? ts : null;
}

/** The ISO date `days` before `iso`. */
export function isoMinusDays(iso: string, days: number): string {
  const ts = isoTs(iso) ?? Date.now();
  return new Date(ts - days * DAY).toISOString().slice(0, 10);
}

/**
 * `iso` plus `months` UTC calendar months. A day the target month lacks is
 * clamped to its last day (2024-02-29 + 24 months = 2026-02-28), never rolled
 * into the next month.
 */
export function addUtcMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const total = m - 1 + months;
  const year = y + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(d, last))).toISOString().slice(0, 10);
}

/**
 * A date range's problem as an i18n key, or null when it is valid: real ISO
 * dates, start not after end, nothing in the future, and within the limit
 * (days, or UTC calendar months for statements).
 */
export function rangeProblem(start: string, end: string, limit: { maxDays: number } | { maxMonths: number }, today: string): string | null {
  const s = isoTs(start);
  const e = isoTs(end);
  if (s === null || e === null) return "products.range.invalid";
  if (s > e) return "products.range.order";
  if (start > today || end > today) return "products.range.future";
  if ("maxDays" in limit) {
    if ((e - s) / DAY > limit.maxDays) return "products.range.tooLongDays";
  } else {
    if (end > addUtcMonths(start, limit.maxMonths)) return "products.range.tooLongMonths";
  }
  return null;
}

/**
 * Drops answers that arrive after the thing they were about has changed: each
 * request takes a ticket, and `invalidate` (a new connection state, a saved
 * toggle, an unmount) makes every earlier ticket stale.
 */
export function createRequestGuard() {
  let generation = 0;
  return {
    begin: () => generation,
    isCurrent: (ticket: number) => ticket === generation,
    invalidate: () => {
      generation += 1;
    },
  };
}
export type RequestGuard = ReturnType<typeof createRequestGuard>;

// ── shared bits ────────────────────────────────────────────────────────────

/** The translated product name, falling back to the server's label. */
export function productLabel(t: I18n["t"], id: ProductId, fallback?: string): string {
  const key = `products.name.${id}`;
  const text = t(key);
  return text === key ? (fallback ?? id) : text;
}

/** The translated cost note, falling back to the server's own warning. */
export function costNote(t: I18n["t"], item: ProductCatalogItem | undefined): string | null {
  if (!item) return null;
  const key = `products.cost.${item.id}`;
  const text = t(key);
  if (text !== key) return text;
  return item.costWarning ?? null;
}

const PRIORITY_TONE = { essential: "ok", very_high: "info", high: "info", medium: undefined, low: undefined } as const;

function PriorityChip({ priority }: { priority: ProductCatalogItem["priority"] }) {
  const { t } = useI18n();
  return <Chip tone={PRIORITY_TONE[priority] ?? ""}>{t(`products.priority.${priority}`)}</Chip>;
}

function OnOff({ on, onText, offText }: { on: boolean; onText: string; offText: string }) {
  return <Chip tone={on ? "ok" : "warn"}>{on ? onText : offText}</Chip>;
}

function depsText(t: I18n["t"], catalog: readonly ProductCatalogItem[], ids: readonly ProductId[]): string {
  return ids.map((d) => productLabel(t, d, catalog.find((c) => c.id === d)?.label)).join(", ");
}

/** A switch drawn like the pending-visibility one on Profiles. */
function Switch(props: { checked: boolean; label: string; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="switch" title={props.label}>
      <input type="checkbox" checked={props.checked} disabled={props.disabled ?? false} aria-label={props.label} onChange={(e) => props.onChange(e.target.checked)} />
      <span className="switch-track" aria-hidden="true" />
    </label>
  );
}

// ── Settings: global availability (admin) ──────────────────────────────────

export function ProductAvailability({ config, onSaved }: { config: ProductsConfig; onSaved: (c: ProductsConfig) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<ProductFlags>(() => normalizeFlags(config.globalEnabled));
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);
  useEffect(() => setDraft(normalizeFlags(config.globalEnabled)), [config.globalEnabled]);
  const saved = normalizeFlags(config.globalEnabled);
  const dirty = !sameFlags(draft, saved);
  const turningOff = PRODUCT_IDS.some((id) => saved[id] && !draft[id]);
  const effective = effectivePreview(draft, allFlags(true), config.catalog);

  async function save() {
    // Turning a product off here is local only: say so before it is saved.
    if (turningOff && !window.confirm(t("products.global.offConfirm"))) return;
    setSaving(true);
    setMsg(null);
    try {
      onSaved(await api.setProductsConfig(flagsPayload(draft).enabled));
      setMsg({ tone: "ok", text: t("settings.saved") });
    } catch (e) {
      setMsg({ tone: e instanceof ApiError && e.code === "product_policy_busy" ? "warn" : "error", text: errorText(t, e instanceof ApiError ? e.code : "network") });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <div className="panel-head-main">
          <h3>{t("products.global.title")}</h3>
          <p className="muted small">{t("products.global.help")}</p>
        </div>
      </div>
      <Notice tone="warn">
        <span>{t("products.global.billing")}</span>
        {config.billingWarning && <span className="product-note">{config.billingWarning}</span>}
      </Notice>
      {msg && (
        <Notice tone={msg.tone} onDismiss={() => setMsg(null)} dismissLabel={t("shell.dismiss")}>
          {msg.text}
        </Notice>
      )}
      <div className="table-scroll">
        <table className="data-table product-table">
          <thead>
            <tr>
              <th scope="col">{t("products.col.product")}</th>
              <th scope="col">{t("products.col.priority")}</th>
              <th scope="col">{t("products.col.available")}</th>
              <th scope="col">{t("products.col.needs")}</th>
              <th scope="col">{t("products.col.cost")}</th>
            </tr>
          </thead>
          <tbody>
            {config.catalog.map((c) => {
              const name = productLabel(t, c.id, c.label);
              const blocked = draft[c.id] && !effective[c.id];
              return (
                <tr key={c.id}>
                  <th scope="row">
                    <span className="product-name">{name}</span>
                    <span className="muted small">{t(`products.kind.${c.kind}`)}</span>
                  </th>
                  <td>
                    <PriorityChip priority={c.priority} />
                  </td>
                  <td>
                    <span className="product-toggle">
                      <Switch checked={draft[c.id]} label={`${t("products.col.available")}: ${name}`} disabled={saving} onChange={(on) => setDraft((d) => setFlag(d, c.id, on))} />
                      {blocked && <Chip tone="warn">{t("products.needsFirst", { deps: depsText(t, config.catalog, missingDependencies(c.id, draft, config.catalog)) })}</Chip>}
                    </span>
                  </td>
                  <td className="small">{c.dependencies.length > 0 ? depsText(t, config.catalog, c.dependencies) : <span className="muted">{t("products.none")}</span>}</td>
                  <td className="small">{costNote(t, c) ?? <span className="muted">{t("products.noExtraCost")}</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="field-hint">{t("products.global.offNote")}</p>
      <div className="button-row start">
        <button type="button" className="secondary" disabled={!dirty || saving} onClick={() => void save()}>
          <FiCheck aria-hidden="true" />
          {t("common.save")}
        </button>
        {dirty && (
          <button type="button" className="text-button" disabled={saving} onClick={() => setDraft(saved)}>
            {t("common.cancel")}
          </button>
        )}
      </div>
    </section>
  );
}

// ── Connections: options for a new Link ────────────────────────────────────

export function LinkOptions(props: { config: ProductsConfig; disabled: boolean; onStart: (body: LinkTokenRequest) => void; onCancel: () => void }) {
  const { t } = useI18n();
  const global = normalizeFlags(props.config.globalEnabled);
  const primaries = linkPrimaryOptions(global);
  const [primary, setPrimary] = useState<CoreProduct>(primaries.includes("transactions") ? "transactions" : (primaries[0] ?? "transactions"));
  const [extras, setExtras] = useState<ReadonlySet<ProductId>>(new Set());
  const [ack, setAck] = useState(false);
  const today = todayIso();
  const [start, setStart] = useState(isoMinusDays(today, 365));
  const [end, setEnd] = useState(today);

  const plan = planLink(primary, extras, global);
  const dateProblem = plan.needsDates ? rangeProblem(start, end, { maxMonths: 24 }, today) : null;
  const ready = (!plan.needsCost || ack) && dateProblem === null && primaries.length > 0;
  const label = (id: ProductId) => productLabel(t, id, props.config.catalog.find((c) => c.id === id)?.label);
  const optional = props.config.catalog.filter((c) => c.id !== primary && global[c.id]);

  const toggle = (id: ProductId, on: boolean) => {
    setAck(false);
    setExtras((s) => {
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  return (
    <section className="panel link-options" aria-labelledby="link-options-title">
      <div className="panel-head">
        <div className="panel-head-main">
          <h3 id="link-options-title">{t("products.link.title")}</h3>
          <p className="muted small">{t("products.link.help")}</p>
        </div>
      </div>
      {primaries.length === 0 ? (
        <Notice tone="warn">{t("products.link.noPrimary")}</Notice>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!ready) return;
            props.onStart(linkTokenBody(plan, { costAcknowledged: ack, ...(plan.needsDates ? { statements: { startDate: start, endDate: end } } : {}) }));
          }}
        >
          <fieldset>
            <legend>{t("products.link.primary")}</legend>
            <div className="segmented">
              {primaries.map((p) => (
                <label key={p}>
                  <input
                    type="radio"
                    name="primary"
                    value={p}
                    checked={primary === p}
                    onChange={() => {
                      setPrimary(p);
                      setAck(false);
                    }}
                  />
                  <span>{label(p)}</span>
                </label>
              ))}
            </div>
            <span className="field-hint">{t("products.link.primaryHelp")}</span>
          </fieldset>

          {plan.needsDates && (
            <div className="field-row">
              <label>
                {t("products.range.start")}
                <input type="date" value={start} max={today} onChange={(e) => setStart(e.target.value)} required />
              </label>
              <label>
                {t("products.range.end")}
                <input type="date" value={end} max={today} onChange={(e) => setEnd(e.target.value)} required />
              </label>
            </div>
          )}
          {dateProblem && <p className="field-hint error-text">{t(dateProblem, { months: 24, days: 365 })}</p>}

          {optional.length > 0 && (
            <fieldset>
              <legend>{t("products.link.extras")}</legend>
              {optional.map((c) => {
                const later = c.id === "statements" || c.id === "assets";
                const missing = missingDependencies(c.id, plan.enabled, props.config.catalog);
                return (
                  <label key={c.id} className="check">
                    <input type="checkbox" checked={extras.has(c.id)} onChange={(e) => toggle(c.id, e.target.checked)} />
                    <span>
                      {label(c.id)}
                      {later && <span className="muted small"> · {t("products.link.grantLater")}</span>}
                      {extras.has(c.id) && missing.length > 0 && <span className="muted small"> · {t("products.needsFirst", { deps: depsText(t, props.config.catalog, missing) })}</span>}
                    </span>
                  </label>
                );
              })}
            </fieldset>
          )}

          <p className="field-hint">
            {t("products.link.summary", {
              primary: label(plan.primary),
              extra: plan.additionalConsent.length > 0 ? plan.additionalConsent.map(label).join(", ") : t("products.none"),
            })}
            {plan.grantLater.length > 0 && ` ${t("products.link.laterList", { list: plan.grantLater.map(label).join(", ") })}`}
          </p>
          <p className="field-hint">{t("products.notEntitlement")}</p>

          {plan.needsCost && (
            <label className="check cost-ack">
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
              <span>{t("products.link.costAck")}</span>
            </label>
          )}
          <div className="button-row start">
            <button type="submit" className="primary" disabled={!ready || props.disabled}>
              <FiLink aria-hidden="true" />
              {t("products.link.continue")}
            </button>
            <button type="button" className="secondary" onClick={props.onCancel} disabled={props.disabled}>
              <FiX aria-hidden="true" />
              {t("common.cancel")}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

// ── Connections: per-connection products ───────────────────────────────────

export function ProductControls(props: {
  itemId: string;
  itemName: string;
  /** A removed bank kept only for its retained reports: list and remove them, nothing else. */
  cleanupOnly: boolean;
  /** Called when a cleanup-only bank has no reports left, so the list can drop it. */
  onCleared?: () => void;
  config: ProductsConfig;
  /** Changes when the connection list is re-read, so older answers are dropped. */
  version: number;
  disabled: boolean;
}) {
  const { t } = useI18n();
  // A cleanup-only bank has nothing else to show, so its (free, local) report list starts open.
  const [open, setOpen] = useState(props.cleanupOnly);
  const [view, setView] = useState<ItemProductsView | null>(null);
  const [draft, setDraft] = useState<ProductFlags | null>(null);
  const [msg, setMsg] = useState<{ tone: Tone; text: string } | null>(null);
  const [working, setWorking] = useState<string | null>(null);
  const guard = useRef(createRequestGuard());
  const panelId = `products-${props.itemId}`;

  // A new connection state (re-read list, other item) makes in-flight answers stale.
  useEffect(() => {
    const g = guard.current;
    g.invalidate();
    return () => g.invalidate();
  }, [props.itemId, props.version]);

  /** Local state only: no Plaid call, no charge. */
  async function load(): Promise<ItemProductsView | null> {
    const ticket = guard.current.begin();
    try {
      const v = await api.itemProducts(props.itemId);
      if (!guard.current.isCurrent(ticket)) return null;
      setView(v);
      setDraft(normalizeFlags(v.enabled));
      return v;
    } catch (e) {
      if (guard.current.isCurrent(ticket)) setMsg({ tone: "error", text: errorText(t, e instanceof ApiError ? e.code : "network") });
      return null;
    }
  }

  /** After a cleanup-only bank's last report is gone, the connection list is re-read (locally) and it disappears. */
  async function afterReportRemoved() {
    if (!props.cleanupOnly) return;
    const v = await load();
    if (v && v.reports.length === 0) props.onCleared?.();
  }

  // Loading the local product state when the section opens is free; nothing here reaches Plaid.
  useEffect(() => {
    if (open) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, props.itemId, props.version]);

  const global = normalizeFlags(props.config.globalEnabled);
  const saved = view ? normalizeFlags(view.enabled) : null;
  const local = draft ?? saved ?? legacyFlags();
  const preview = effectivePreview(global, local, props.config.catalog);
  const dirty = saved !== null && draft !== null && !sameFlags(draft, saved);
  const label = (id: ProductId) => productLabel(t, id, props.config.catalog.find((c) => c.id === id)?.label);

  async function save() {
    if (!draft) return;
    setWorking("save");
    setMsg(null);
    guard.current.invalidate();
    const ticket = guard.current.begin();
    try {
      const v = await api.setItemProducts(props.itemId, flagsPayload(draft).enabled);
      if (!guard.current.isCurrent(ticket)) return;
      setView(v);
      setDraft(normalizeFlags(v.enabled));
      setMsg({ tone: "ok", text: t("products.item.saved") });
    } catch (e) {
      if (guard.current.isCurrent(ticket)) setMsg({ tone: "error", text: errorText(t, e instanceof ApiError ? e.code : "network") });
    } finally {
      setWorking(null);
    }
  }

  /** Asks the bank for access to one more product on this same connection (not a new one). */
  async function grant(product: CoreProduct, statements?: StatementsRange) {
    const entry = props.config.catalog.find((c) => c.id === product);
    const note = costNote(t, entry) ?? t("products.noExtraCost");
    if (!window.confirm(t("products.grant.confirm", { product: label(product), bank: props.itemName, cost: note }))) return;
    setWorking(`grant:${product}`);
    setMsg(null);
    const ticket = guard.current.begin();
    try {
      const res = await api.consentToken(props.itemId, { product, ...(statements ? { statements } : {}), confirmCost: true });
      const done = await runLinkFlow(res, { itemId: props.itemId, product });
      if (!guard.current.isCurrent(ticket)) return;
      setMsg(done ? { tone: "ok", text: t("products.grant.done", { product: label(product) }) } : { tone: "info", text: t("products.grant.cancelled") });
      if (done) await load();
    } catch (e) {
      if (guard.current.isCurrent(ticket))
        setMsg({ tone: "error", text: e instanceof ApiError ? errorText(t, e.code) : t("home.plaidExited", { msg: (e as Error).message }) });
    } finally {
      setWorking(null);
    }
  }

  return (
    <div className="product-controls">
      <button type="button" className="text-button disclosure" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
        <FiChevronDown aria-hidden="true" className="disclosure-caret" />
        {props.cleanupOnly ? t("products.assets.retained") : t("products.item.toggle")}
      </button>
      {open && (
        <div id={panelId} className="product-body">
          {msg && (
            <Notice tone={msg.tone} onDismiss={() => setMsg(null)} dismissLabel={t("shell.dismiss")}>
              {msg.text}
            </Notice>
          )}
          {!view ? (
            !msg && <p className="muted small">{t("products.loading")}</p>
          ) : (
            <>
              {!props.cleanupOnly && (
                <>
                  <p className="muted small">{t("products.item.help")}</p>
                  <div className="table-scroll">
                    <table className="data-table product-table">
                      <thead>
                        <tr>
                          <th scope="col">{t("products.col.product")}</th>
                          <th scope="col">{t("products.col.available")}</th>
                          <th scope="col">{t("products.col.local")}</th>
                          <th scope="col">{t("products.col.effective")}</th>
                          <th scope="col">{t("products.col.needs")}</th>
                          <th scope="col">{t("products.col.cost")}</th>
                          <th scope="col">{t("products.col.access")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {props.config.catalog.map((c) => {
                          const name = label(c.id);
                          const why = unavailableReason(c.id, global, local, props.config.catalog);
                          const target = consentTarget(c.id);
                          return (
                            <tr key={c.id}>
                              <th scope="row">
                                <span className="product-name">{name}</span>
                                <PriorityChip priority={c.priority} />
                                {view.primaryProduct === c.id && <Chip tone="info">{t("products.item.primary")}</Chip>}
                              </th>
                              <td>
                                <OnOff on={global[c.id]} onText={t("products.state.on")} offText={t("products.state.adminOff")} />
                              </td>
                              <td>
                                <Switch
                                  checked={local[c.id]}
                                  label={`${t("products.col.local")}: ${name}`}
                                  disabled={working !== null || props.disabled}
                                  onChange={(on) => setDraft((d) => setFlag(d ?? local, c.id, on))}
                                />
                              </td>
                              <td>
                                {preview[c.id] ? (
                                  <Chip tone="ok">{t("products.state.effective")}</Chip>
                                ) : (
                                  <span className="muted small">
                                    {why?.reason === "dependency"
                                      ? t("products.needsFirst", { deps: depsText(t, props.config.catalog, why.missing) })
                                      : why?.reason === "global"
                                        ? t("products.state.adminOff")
                                        : t("products.state.off")}
                                  </span>
                                )}
                              </td>
                              <td className="small">{c.dependencies.length > 0 ? depsText(t, props.config.catalog, c.dependencies) : <span className="muted">{t("products.none")}</span>}</td>
                              <td className="small">{costNote(t, c) ?? <span className="muted">{t("products.noExtraCost")}</span>}</td>
                              <td className="small">
                                {target === c.id && preview[c.id] && c.id !== view.primaryProduct ? (
                                  <GrantButton product={target} name={name} disabled={working !== null || props.disabled || dirty} onGrant={(range) => void grant(target, range)} />
                                ) : target && target !== c.id ? (
                                  <span className="muted">{t("products.grant.uses", { product: label(target) })}</span>
                                ) : !target ? (
                                  <span className="muted">{t("products.grant.existing")}</span>
                                ) : (
                                  <span className="muted">—</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <p className="field-hint">
                    {t("products.item.localOnly")} {t("products.notEntitlement")}
                  </p>
                  <div className="button-row start">
                    <button type="button" className="secondary" disabled={!dirty || working !== null || props.disabled} onClick={() => void save()}>
                      <FiCheck aria-hidden="true" />
                      {t("common.save")}
                    </button>
                    {dirty && (
                      <button type="button" className="text-button" onClick={() => saved && setDraft(saved)}>
                        {t("common.cancel")}
                      </button>
                    )}
                  </div>
                </>
              )}
              <ProductData
                itemId={props.itemId}
                view={view}
                catalog={props.config.catalog}
                effective={dirty ? normalizeFlags(view.effective) : preview}
                removed={props.cleanupOnly}
                disabled={props.disabled || working !== null || dirty}
                guard={guard.current}
                onReload={async () => void (await load())}
                onReportRemoved={afterReportRemoved}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Statements need a date range before the bank is asked; the others go straight to the confirm. */
function GrantButton({ product, name, disabled, onGrant }: { product: CoreProduct; name: string; disabled: boolean; onGrant: (range?: StatementsRange) => void }) {
  const { t } = useI18n();
  const today = todayIso();
  const [asking, setAsking] = useState(false);
  const [start, setStart] = useState(isoMinusDays(today, 365));
  const [end, setEnd] = useState(today);
  if (product !== "statements" || !asking)
    return (
      <button type="button" className="text-button" disabled={disabled} onClick={() => (product === "statements" ? setAsking(true) : onGrant())}>
        <FiKey aria-hidden="true" /> {t("products.grant.button")}
        <span className="visually-hidden">: {name}</span>
      </button>
    );
  const problem = rangeProblem(start, end, { maxMonths: 24 }, today);
  return (
    <span className="product-inline-form">
      <label>
        {t("products.range.start")}
        <input type="date" value={start} max={today} onChange={(e) => setStart(e.target.value)} />
      </label>
      <label>
        {t("products.range.end")}
        <input type="date" value={end} max={today} onChange={(e) => setEnd(e.target.value)} />
      </label>
      {problem && <span className="field-hint error-text">{t(problem, { months: 24, days: 365 })}</span>}
      <span className="button-row start">
        <button type="button" className="secondary" disabled={disabled || problem !== null} onClick={() => onGrant({ startDate: start, endDate: end })}>
          {t("products.grant.button")}
        </button>
        <button type="button" className="text-button" onClick={() => setAsking(false)}>
          {t("common.cancel")}
        </button>
      </span>
    </span>
  );
}

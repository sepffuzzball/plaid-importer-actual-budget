// Typed calls to the server. Page types come straight from the server's view
// builders, so the app and the API can't drift apart without the typecheck noticing.

import type { BannerView } from "../../src/api/banners";
import type { ConnectionsView as BackendConnectionsView, ConnectionView as BackendConnectionView } from "../../src/api/connections";
import type { HistoryView, OrphanView } from "../../src/api/history";
import type { OverviewView } from "../../src/api/overview";
import type { ProfileFormView, ProfilesView } from "../../src/api/profiles";
import type { ScheduleFormView, SchedulesView } from "../../src/api/schedules";
import type { SettingsView } from "../../src/api/settings";
import type { CoreProduct, ProductFlags, ProductId, ProductKind, ProductPriority } from "../../src/products/catalog";
import type { ConfigView, ItemView } from "../../src/products/service";
import type { ActionAttempt, AssetReportDto } from "../../src/products/store";

export type { BannerView, HistoryView, OrphanView, OverviewView, ProfileFormView, ProfilesView, ScheduleFormView, SchedulesView, SettingsView };
export type { ConnectionAccountView } from "../../src/api/connections";
/**
 * A connection as the list shows it. A removed bank is listed only while it
 * still owns retained asset reports; the server marks it `cleanupOnly` (with
 * no accounts), and the only thing left to do with it is remove those reports.
 */
export type ConnectionView = BackendConnectionView & { cleanupOnly?: boolean };
export type ConnectionsView = Omit<BackendConnectionsView, "items"> & { items: ConnectionView[] };
/** True for a bank that is gone except for reports that still need cleaning up. */
export const isCleanupOnly = (item: Pick<ConnectionView, "status" | "cleanupOnly">) => item.cleanupOnly === true || item.status === "removed";
export type { ProfileView, ProfileAccountView } from "../../src/api/profiles";
export type { ScheduleView } from "../../src/api/schedules";
export type { HistoryRunView } from "../../src/api/history";
export type { CoreProduct, ProductFlags, ProductId, ProductKind, ProductPriority };

export type Me = { username: string; isAdmin: boolean; version: string };
export type SyncResult = {
  status: string;
  totalImported: number;
  synced: { itemId: string; imported: number; lastSyncedAt: number | null }[];
  skipped: SyncSkip[];
};
/** Why a connection sat out a manual sync. Older servers send no reason: that was the sync limit. */
export type SyncSkipReason = "product_disabled" | "busy" | "rate_limited" | "unconfirmed_action";
export type SyncSkip = { itemId: string; name: string; reason?: SyncSkipReason; retryAfterMinutes?: number };
/** How a profile signs in to its Actual server. Legacy profiles are "password". */
export type AuthMethod = "password" | "apikey";
/** The credential for one auth method. Only the matching field is ever sent. */
export type ServerAuth = { authMethod: "password"; serverPassword: string } | { authMethod: "apikey"; serverApiKey: string };
export type ProfileInput = { name: string; serverUrl: string; budgetId: string; encryptionPassword: string } & ServerAuth;

/**
 * Pairs a typed secret with its method, so a password is never sent as a key or the other way round.
 * API keys are trimmed (whitespace-only is blank, as on the server); passwords go exactly as typed.
 */
export function serverAuth(authMethod: AuthMethod, secret: string): ServerAuth {
  return authMethod === "apikey" ? { authMethod, serverApiKey: secret.trim() } : { authMethod, serverPassword: secret };
}
export type ScheduleInput = { name: string; daysOfWeek: number[]; timeOfDay: string; repeatWeeks: number; timezone: string; plaidItemIds: string[] };

/** Safe extra facts a failed call may carry: never a raw exception or readable provider text. */
export type ApiErrorDetail = { upstreamCode?: string; requestId?: string; retryAfterSeconds?: number };

/** A failed call: `code` is the server's error (a catalog key, or a code like "plaid_link_token_failed"). */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly detail: ApiErrorDetail = {},
  ) {
    super(code);
  }
}

// ── Plaid products ───────────────────────────────────────────────────────
// Shapes the product routes answer with. The server sanitizes every payload;
// raw tokens never reach the browser.

/** The global config and per-item view exactly as the product service builds them. */
export type ProductsConfig = ConfigView;
export type ProductCatalogItem = ConfigView["catalog"][number];
export type ItemProductsView = ItemView;
/** `id` is the local report id every report action takes; `reportId` is Plaid's, for display only. */
export type AssetReportView = AssetReportDto;
export type ActionAttemptView = ActionAttempt;

/** Every product action a person can start by hand. `transactions_sync` stays on the existing sync route. */
export const PRODUCT_ACTIONS = [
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
  "consent_check",
] as const;
export type ProductAction = (typeof PRODUCT_ACTIONS)[number];
/** Actions that answer with a PDF instead of JSON. */
export type BinaryAction = "statements_download" | "assets_download";
export type JsonAction = Exclude<ProductAction, BinaryAction>;

export type ActionParams = {
  startDate?: string;
  endDate?: string;
  statementId?: string;
  reportId?: string;
  daysRequested?: number;
};

/** One action's answer. `requested` is an accepted request, not fresh data. */
export type ActionResponse = {
  ok: true;
  action: ProductAction;
  state: "ready" | "requested" | "unconfirmed";
  data: unknown;
  requestId?: string;
  fetchedAt: number | string;
  /** Set by the client: the server answered 202 (accepted, still pending). */
  accepted?: boolean;
};

/** Only metadata reads skip the cost acknowledgement; every provider call carries it. */
export const isFreeAction = (action: ProductAction) => action === "consent_check";

/** The body an action posts: its parameters, plus the cost acknowledgement for provider calls. */
export function actionBody(action: ProductAction, params: ActionParams = {}): ActionParams & { confirmCost?: true } {
  const body: ActionParams & { confirmCost?: true } = {};
  for (const key of ["startDate", "endDate", "statementId", "reportId", "daysRequested"] as const) {
    const v = params[key];
    if (v !== undefined && v !== "") (body as Record<string, unknown>)[key] = v;
  }
  if (!isFreeAction(action)) body.confirmCost = true;
  return body;
}

export type LinkFlowKind = "new" | "reauth" | "account_selection" | "consent";
/** Every Link token now names the server-side flow it belongs to. */
export type LinkTokenResponse = { link_token: string; flow_id: string; flow_kind: LinkFlowKind };
export type StatementsRange = { startDate: string; endDate: string };
export type LinkTokenRequest = { primaryProduct: CoreProduct; enabled: ProductFlags; statements?: StatementsRange; confirmCost?: true };
export type ConsentTokenRequest = { product: CoreProduct; statements?: StatementsRange; confirmCost: true };

const viewerZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init.method ?? "GET",
      // Only send a content type with a body: the server rejects an empty JSON body.
      ...(init.body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) }),
    });
  } catch {
    throw new ApiError("network", 0);
  }
  if (res.status === 401) {
    location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
    throw new ApiError("unauthenticated", 401);
  }
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw errorFrom(res, body);
  if (res.status === 202 && body && typeof body === "object" && !Array.isArray(body)) return { ...body, accepted: true } as T;
  return body as T;
}

const UPSTREAM_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,100}$/;
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * Builds an ApiError from a failed answer, keeping only safe fields: the error
 * code, Plaid's upper-case error code, a request id and a retry hint. Readable
 * `hint`/`detail` text and anything else in the body is ignored.
 */
export function errorFrom(res: { status: number; headers: { get(name: string): string | null } }, body: unknown): ApiError {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const match = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : undefined);
  const detail: ApiErrorDetail = {};
  const upstream = match(b.upstreamCode, UPSTREAM_CODE) ?? match(b.code, UPSTREAM_CODE);
  if (upstream) detail.upstreamCode = upstream;
  const requestId = match(b.requestId, REQUEST_ID);
  if (requestId) detail.requestId = requestId;
  const retry = Number(res.headers.get("retry-after") ?? b.retryAfter);
  if (Number.isFinite(retry) && retry > 0) detail.retryAfterSeconds = Math.ceil(retry);
  return new ApiError(match(b.error, ERROR_CODE) ?? `http_${res.status}`, res.status, detail);
}

/** A JSON action answer, checked for shape; anything else is not trusted as one. */
export function asActionResponse(body: unknown, status: number): ActionResponse | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (b.ok !== true || typeof b.action !== "string" || !(PRODUCT_ACTIONS as readonly string[]).includes(b.action)) return null;
  if (b.state !== "ready" && b.state !== "requested" && b.state !== "unconfirmed") return null;
  const res: ActionResponse = {
    ok: true,
    action: b.action as ProductAction,
    state: b.state,
    data: b.data ?? null,
    fetchedAt: typeof b.fetchedAt === "number" || typeof b.fetchedAt === "string" ? b.fetchedAt : Date.now(),
  };
  if (typeof b.requestId === "string" && REQUEST_ID.test(b.requestId)) res.requestId = b.requestId;
  if (status === 202) res.accepted = true;
  return res;
}

/** At most this much JSON is read from a download route that didn't send a file. */
export const DOWNLOAD_JSON_MAX = 64 * 1024;

export type DownloadResult = { kind: "file"; blob: Blob; filename: string | null } | { kind: "json"; res: ActionResponse };

/**
 * A call that may answer with a file. A 200 PDF is read as a Blob and never
 * parsed. A JSON answer (202 still preparing, or a 200 "unconfirmed" when it is
 * unclear whether Plaid ran the call) is read, bounded, as an action result so
 * the caller can show it instead of downloading. Failures are JSON errors.
 */
export async function callBlob(path: string, body: unknown): Promise<DownloadResult> {
  let res: Response;
  try {
    res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  } catch {
    throw new ApiError("network", 0);
  }
  if (res.status === 401) {
    location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
    throw new ApiError("unauthenticated", 401);
  }
  const type = (res.headers.get("content-type") ?? "").toLowerCase();
  const readJson = async (): Promise<unknown> => {
    const text = await res.text().catch(() => "");
    if (text.length > DOWNLOAD_JSON_MAX) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  if (!res.ok) throw errorFrom(res, type.includes("json") ? await readJson() : null);
  if (res.status === 200 && type.startsWith("application/pdf")) {
    return { kind: "file", blob: await res.blob(), filename: filenameFrom(res.headers.get("content-disposition")) };
  }
  if (type.includes("json")) {
    const parsed = asActionResponse(await readJson(), res.status);
    if (parsed) return { kind: "json", res: parsed };
  }
  throw new ApiError("unexpected_download", res.status);
}

/** The file name from a Content-Disposition header, stripped of anything path-like. */
export function filenameFrom(disposition: string | null): string | null {
  const m = disposition?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
  if (!m?.[1]) return null;
  let name = m[1];
  try {
    name = decodeURIComponent(name);
  } catch {}
  name = name.replace(/[\\/\u0000-\u001f]/g, "_").trim();
  return name.length > 0 ? name.slice(0, 120) : null;
}

/** Report ids a disconnect left at Plaid (and still holds locally for cleanup). */
export function remainingReports(res: unknown): string[] {
  const ids = res && typeof res === "object" ? (res as { remainingReportIds?: unknown }).remainingReportIds : undefined;
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
}

const enc = encodeURIComponent;

const withTz = (path: string, extra = "") => `${path}?tz=${encodeURIComponent(viewerZone())}${extra}`;

export const api = {
  me: () => call<Me>("/api/me"),
  banners: () => call<{ banners: BannerView[] }>("/api/banners"),
  dismissBanner: (key: string) => call<null>(`/banners/${encodeURIComponent(key)}/dismiss`, { method: "POST" }),

  overview: () => call<OverviewView>(withTz("/api/overview")),

  connections: () => call<ConnectionsView>("/api/connections"),
  sync: (body: { scope: "all" } | { scope: "selected"; plaidAccountIds: string[] }) => call<SyncResult>("/sync", { method: "POST", body }),
  linkToken: (body: LinkTokenRequest) => call<LinkTokenResponse>("/link/token", { method: "POST", body }),
  /** The old exchange path; it now needs the flow it belongs to. Prefer `completeFlow`. */
  exchange: (publicToken: string, flowId: string) => call<{ ok: true }>("/link/exchange", { method: "POST", body: { public_token: publicToken, flow_id: flowId } }),
  /** Finishes any Link flow; the server reads what kind it was from its own record. */
  completeFlow: (flowId: string, body: { public_token?: string }) =>
    call<{ ok: true; item_id?: string }>(`/link/flows/${enc(flowId)}/complete`, { method: "POST", body }),
  updateToken: (itemId: string) => call<LinkTokenResponse>(`/link/items/${enc(itemId)}/update-token`, { method: "POST" }),
  markActive: (itemId: string) => call<{ ok: true }>(`/link/items/${enc(itemId)}/mark-active`, { method: "POST" }),
  accountSelectToken: (itemId: string) => call<LinkTokenResponse>(`/link/items/${enc(itemId)}/account-select-token`, { method: "POST" }),
  consentToken: (itemId: string, body: ConsentTokenRequest) => call<LinkTokenResponse>(`/link/items/${enc(itemId)}/consent-token`, { method: "POST", body }),
  refreshAccounts: (itemId: string) => call<{ ok: true }>(`/link/items/${enc(itemId)}/refresh-accounts`, { method: "POST" }),
  /** 204, or the asset reports that outlive the connection and still need cleaning up. */
  removeItem: (itemId: string) => call<{ ok: true; remainingReportIds?: string[] } | null>(`/link/items/${enc(itemId)}`, { method: "DELETE" }),

  productsConfig: () => call<ProductsConfig>("/api/products/config"),
  setProductsConfig: (enabled: ProductFlags) => call<ProductsConfig>("/api/products/config", { method: "PUT", body: { enabled } }),
  itemProducts: (itemId: string) => call<ItemProductsView>(`/api/products/items/${enc(itemId)}`),
  setItemProducts: (itemId: string, enabled: ProductFlags) => call<ItemProductsView>(`/api/products/items/${enc(itemId)}`, { method: "PUT", body: { enabled } }),
  productAction: (itemId: string, action: JsonAction, params: ActionParams = {}) =>
    call<ActionResponse>(`/api/products/items/${enc(itemId)}/actions/${enc(action)}`, { method: "POST", body: actionBody(action, params) }),
  productDownload: (itemId: string, action: BinaryAction, params: ActionParams) =>
    callBlob(`/api/products/items/${enc(itemId)}/actions/${enc(action)}`, actionBody(action, params)),
  acknowledgeAttempt: (itemId: string, attemptId: string) =>
    call<{ ok: true }>(`/api/products/items/${enc(itemId)}/attempts/${enc(attemptId)}/acknowledge`, { method: "POST", body: { confirmCost: true } }),
  removeAccount: (itemId: string, plaidAccountId: string) =>
    call<null>(`/link/items/${encodeURIComponent(itemId)}/accounts/${encodeURIComponent(plaidAccountId)}`, { method: "DELETE" }),

  profiles: () => call<ProfilesView>("/api/profiles"),
  profileForm: (id: string | null) => call<ProfileFormView>(id === null ? "/api/profiles/new" : `/api/profiles/${encodeURIComponent(id)}`),
  createProfile: (body: ProfileInput) => call<{ id: number }>("/api/profiles", { method: "POST", body }),
  updateProfile: (id: number, body: ProfileInput) => call<{ id: number }>(`/api/profiles/${id}`, { method: "PUT", body }),
  deleteProfile: (id: number) => call<null>(`/profiles/${id}/delete`, { method: "POST" }),
  budgets: (serverUrl: string, auth: ServerAuth) =>
    call<{ budgets: { syncId: string; name: string }[] }>("/profiles/budgets", { method: "POST", body: { serverUrl, ...auth } }),
  setMapping: (profileId: number, plaidAccountId: string, actualAccountId: string | null) =>
    actualAccountId === null
      ? call<null>(`/profiles/${profileId}/mappings/${encodeURIComponent(plaidAccountId)}`, { method: "DELETE" })
      : call<{ ok: true }>(`/profiles/${profileId}/mappings/${encodeURIComponent(plaidAccountId)}`, { method: "POST", body: { actualAccountId } }),
  setPendingVisible: (profileId: number, plaidAccountId: string, value: boolean) =>
    call<{ ok: true }>(`/profiles/${profileId}/mappings/${encodeURIComponent(plaidAccountId)}/pending-visible`, { method: "POST", body: { value } }),

  schedules: () => call<SchedulesView>(withTz("/api/schedules")),
  scheduleForm: (id: string | null) => call<ScheduleFormView>(id === null ? "/api/schedules/new" : `/api/schedules/${encodeURIComponent(id)}`),
  createSchedule: (body: ScheduleInput) => call<{ id: number }>("/api/schedules", { method: "POST", body }),
  updateSchedule: (id: number, body: ScheduleInput) => call<{ id: number }>(`/api/schedules/${id}`, { method: "PUT", body }),
  toggleSchedule: (id: number) => call<{ enabled: boolean }>(`/api/schedules/${id}/toggle`, { method: "POST" }),
  deleteSchedule: (id: number) => call<null>(`/schedules/${id}/delete`, { method: "POST" }),

  history: (offset: number) => call<HistoryView>(withTz("/api/history", `&offset=${offset}`)),
  ackOrphan: (id: number) => call<{ orphans: OrphanView[] }>(`/api/history/orphans/${id}/ack`, { method: "POST" }),

  settings: () => call<SettingsView>("/api/settings"),
  setRegistrationSecret: (secret: string) => call<SettingsView>("/api/settings/registration-secret", { method: "PUT", body: { secret } }),
  setSyncLimit: (max: string, windowHours: string) => call<SettingsView>("/api/settings/sync-limit", { method: "PUT", body: { max, windowHours } }),
  setInitialHistory: (days: string) => call<SettingsView>("/api/settings/initial-history", { method: "PUT", body: { days } }),
  adminDeleteProfile: (id: number) => call<null>(`/admin/profiles/${id}/delete`, { method: "POST" }),
};

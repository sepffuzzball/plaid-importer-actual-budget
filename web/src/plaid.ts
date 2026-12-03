// Plaid Link: loads Plaid's script once and opens Link with a token. The token
// and the server-side flow it belongs to are kept in sessionStorage so the
// OAuth return page can re-open the same session after the bank redirects
// back, and finish it as the same kind of flow (never guessing "new").

import { api, type LinkFlowKind, type LinkTokenResponse } from "./api";

const SCRIPT = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
export const TOKEN_KEY = "plaidLinkToken";
/** The flow the stored token belongs to: id, kind and target, never a credential. */
export const FLOW_KEY = "plaidLinkFlow";
/** Matches the server's flow lifetime; an older context is treated as expired. */
export const FLOW_TTL_MS = 15 * 60 * 1000;

type PlaidError = { error_message?: string; display_message?: string; error_code?: string } | null;
type Handler = { open: () => void; destroy?: () => void };
type PlaidGlobal = {
  create: (opts: {
    token: string;
    receivedRedirectUri?: string;
    onSuccess: (publicToken: string) => void;
    onExit: (err: PlaidError) => void;
  }) => Handler;
};

/** What the browser remembers about a Link flow in progress. */
export type FlowContext = { flowId: string; kind: LinkFlowKind; itemId: string | null; product: string | null; startedAt: number };
type KeyStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const KINDS: readonly LinkFlowKind[] = ["new", "reauth", "account_selection", "consent"];

function session(): KeyStore | null {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

/** The context to store for a token the server just issued. */
export function flowContext(res: LinkTokenResponse, target: { itemId?: string; product?: string } = {}, now = Date.now()): FlowContext {
  return { flowId: res.flow_id, kind: res.flow_kind, itemId: target.itemId ?? null, product: target.product ?? null, startedAt: now };
}

/** Stores the token and its flow together; both are needed to resume after OAuth. */
export function saveFlow(store: KeyStore | null, token: string, ctx: FlowContext): void {
  try {
    store?.setItem(TOKEN_KEY, token);
    store?.setItem(FLOW_KEY, JSON.stringify(ctx));
  } catch {
    // Without storage, an OAuth bank can't hand the session back; others still work.
  }
}

export function clearFlow(store: KeyStore | null): void {
  try {
    store?.removeItem(TOKEN_KEY);
    store?.removeItem(FLOW_KEY);
  } catch {}
}

/**
 * The stored token and flow, or why they can't be used. A missing or stale
 * context is never filled in with a guess: the person reopens the connection.
 */
export function readFlow(store: KeyStore | null, now = Date.now()): { ok: true; token: string; ctx: FlowContext } | { ok: false; reason: "missing" | "expired" } {
  let token: string | null = null;
  let raw: string | null = null;
  try {
    token = store?.getItem(TOKEN_KEY) ?? null;
    raw = store?.getItem(FLOW_KEY) ?? null;
  } catch {}
  if (!token || !raw) return { ok: false, reason: "missing" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "missing" };
  }
  const c = parsed as Partial<FlowContext> | null;
  if (!c || typeof c.flowId !== "string" || c.flowId === "" || !KINDS.includes(c.kind as LinkFlowKind) || typeof c.startedAt !== "number") {
    return { ok: false, reason: "missing" };
  }
  if (now - c.startedAt > FLOW_TTL_MS || c.startedAt > now + 60_000) return { ok: false, reason: "expired" };
  return {
    ok: true,
    token,
    ctx: { flowId: c.flowId, kind: c.kind as LinkFlowKind, itemId: c.itemId ?? null, product: c.product ?? null, startedAt: c.startedAt },
  };
}

/**
 * How to finish a flow: always the stored flow's own completion route. Only a
 * new connection needs the public token; update-mode flows omit it.
 */
export function completionRequest(ctx: FlowContext, publicToken: string | null): { flowId: string; body: { public_token?: string } } {
  if (ctx.kind === "new") {
    if (!publicToken) throw new Error("public_token_required");
    return { flowId: ctx.flowId, body: { public_token: publicToken } };
  }
  return { flowId: ctx.flowId, body: {} };
}

/** Finishes a flow on the server, then forgets it whatever the outcome. */
export async function completeFlow(ctx: FlowContext, publicToken: string | null, store: KeyStore | null = session()): Promise<void> {
  try {
    const { flowId, body } = completionRequest(ctx, publicToken);
    await api.completeFlow(flowId, body);
  } finally {
    clearFlow(store);
  }
}

let loading: Promise<PlaidGlobal> | null = null;

function loadPlaid(): Promise<PlaidGlobal> {
  const existing = (window as unknown as { Plaid?: PlaidGlobal }).Plaid;
  if (existing) return Promise.resolve(existing);
  loading ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SCRIPT;
    s.async = true;
    s.onload = () => resolve((window as unknown as { Plaid: PlaidGlobal }).Plaid);
    s.onerror = () => {
      loading = null;
      reject(new Error("plaid_script_failed"));
    };
    document.head.appendChild(s);
  });
  return loading;
}

/** The message Plaid gives for an exit, if it was an error. */
export function plaidExitMessage(err: PlaidError): string | null {
  if (!err) return null;
  return err.display_message || err.error_message || err.error_code || "unknown";
}

/**
 * Opens Link for a stored flow. Resolves with the public token on success, or
 * null when the viewer closes it; rejects with Plaid's message when Link exits
 * with an error. A cancel or error forgets the flow; a success keeps it until
 * `completeFlow` has run.
 */
export async function openLink(token: string, ctx: FlowContext, opts: { receivedRedirectUri?: string } = {}): Promise<string | null> {
  const plaid = await loadPlaid();
  const store = session();
  saveFlow(store, token, ctx);
  return new Promise((resolve, reject) => {
    plaid
      .create({
        token,
        ...(opts.receivedRedirectUri ? { receivedRedirectUri: opts.receivedRedirectUri } : {}),
        onSuccess: (publicToken) => resolve(publicToken),
        onExit: (err) => {
          clearFlow(store);
          const msg = plaidExitMessage(err);
          if (msg) reject(new Error(msg));
          else resolve(null);
        },
      })
      .open();
  });
}

/**
 * The whole flow from a fresh token: open Link, then complete on success.
 * Returns false when the viewer closed Link without finishing.
 */
export async function runLinkFlow(res: LinkTokenResponse, target: { itemId?: string; product?: string } = {}): Promise<boolean> {
  const ctx = flowContext(res, target);
  const publicToken = await openLink(res.link_token, ctx);
  if (publicToken === null) return false;
  await completeFlow(ctx, publicToken);
  return true;
}

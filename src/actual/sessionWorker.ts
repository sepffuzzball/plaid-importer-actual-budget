import { parentPort, workerData } from "node:worker_threads";
// Type-only import (erased at runtime): the worker must NOT import session.js as
// a value, because that transitively loads client.js -> config.js, and the
// worker's minimal env (which deliberately omits APP_URL etc.) would make
// `loadConfig()` call `process.exit(1)`. Types only keep the worker isolated.
import type {
  FailureOrigin,
  FailurePhase,
  SessionWorkerData,
  WorkerDiagnosticCode,
} from "./session.js";
import type * as ActualModuleType from "@actual-app/api";

/**
 * The exact LOCAL budget identity for one Sync ID, as resolved from a single
 * `get-budgets` enumeration. `cloudFileId` / `encryptKeyId` are host-only
 * internal markers (never interpolated into an error message or log), but they
 * MUST be cross-checked against the memory prefs snapshot so a budget whose
 * encryption/cloud identity changed is never silently repaired or re-downloaded.
 */
export type LocalBudgetIdentity = {
  id: string;
  groupId: string;
  cloudFileId?: string;
  encryptKeyId?: string;
};

// ---------------------------------------------------------------------------
// Transport fence.
//
// @actual-app/api captures `globalThis.fetch` at module load (line 60001:
// `var fetch$1 = globalThis.fetch`). We install a wrapping shim BEFORE the SDK
// is imported so the SDK's captured `fetch` is our shim, which lets the worker
// deny every provider request after the staging phase closes the fence while
// keeping the loaded budget in SDK "enabled" (server) mode. In enabled mode
// mutations apply to BOTH SQLite and `messages_crdt`, and the auto-sync that
// fires ~1s after a mutation is denied at the shim BEFORE it dispatches to the
// real network — CRDT messages stay local and are uploaded by the COMMIT worker.
//
// This is an SDK-specific transport fence, NOT a network security sandbox.
// ---------------------------------------------------------------------------
const realFetch = (globalThis as { fetch: typeof fetch }).fetch;
let allowTransport = true;
let realFetchCalls = 0;
let deniedFetches = 0;
const activeFetches = new Set<{ controller: AbortController; promise: Promise<unknown> }>();

// Private, worker-only marker that identifies an error produced by our own
// transport fence. The SDK wraps a denied request in `PostError("network-failure")`
// and keeps the underlying cause in `error.cause`, so the marker must survive that
// wrapper. It is never exported/read by untrusted inputs.
const FENCE_MARKER = Symbol("actual_transport_fenced");

// Phase the worker is currently executing. Updated IMMEDIATELY BEFORE each
// existing operation and reported on every error response. Diagnostic only —
// it never loosens a fatal check. Exported only to the host's validated
// closed-set repr, never surfaced from an untrusted value.
let currentPhase: FailurePhase = "prepare_init";

// Static allowlist of SDK diagnostic codes. Own copy, defined locally so this
// worker module never has to import session.js (which would drag in config.js
// and its env validation). Exposed for tests to prove it stays in sync with
// session.ts's VALID_DIAGNOSTIC_CODES.
export const workerDiagnosticCodes: ReadonlySet<string> = new Set([
  "download-failure",
  "internal",
  "out-of-sync",
  "invalid-schema",
  "clock-drift",
  "not-zip-file",
  "invalid-zip-file",
  "zip-too-large",
  "out-of-sync-migrations",
  "network-failure",
  "missing-key",
  "decrypt-failure",
  "token-expired",
  "invalid-password",
  "budget-not-found",
  "aborted",
  "metadata_not_ready",
]);

const DIAGNOSTIC_CODES = workerDiagnosticCodes;

/**
 * Extract a safe diagnostic code from an SDK error. Only a primitive
 * `error.code` / `error.reason` that is a member of the static allowlist is
 * returned; anything else (message, stack, cause, raw body, config, headers,
 * URL, budget ids) is omitted so a credential can never leak.
 */
function extractDiagnostic(e: unknown): WorkerDiagnosticCode | undefined {
  if (!e || typeof e !== "object") return undefined;
  const code = (e as { code?: unknown }).code;
  if (typeof code === "string" && DIAGNOSTIC_CODES.has(code)) return code as WorkerDiagnosticCode;
  const reason = (e as { reason?: unknown }).reason;
  if (typeof reason === "string" && DIAGNOSTIC_CODES.has(reason)) return reason as WorkerDiagnosticCode;
  return undefined;
}

export function fenceError(): Error {
  // A genuine AbortError DOMException (not a bare Error) so that a fence-close
  // abort is indistinguishable from a native fetch abort to the SDK, which
  // inspects `err.name === "AbortError"`. The private FENCE_MARKER still rides
  // along so the strict classifier can identify OUR abort (vs. a caller/external
  // abort) in the SDK `cause` chain.
  const e = new DOMException("Actual network fenced", "AbortError");
  // `code` is a getter-only accessor on DOMException.prototype, so a plain
  // `.code = ...` assignment silently no-ops in sloppy mode and THROWS in strict
  // (ESM) mode. Define an own data property instead.
  Object.defineProperty(e, "code", {
    value: "actual_session_failed",
    enumerable: true,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(e, FENCE_MARKER, { value: true });
  return e;
}

/**
 * Abort a controller with a freshly minted fence marker. The SDK wraps a denied
 * or aborted request in `PostError("network-failure", { cause })` and the strict
 * classifier only swallows the auto-sync rejection when that `cause` carries the
 * private FENCE_MARKER. A bare `controller.abort()` (no reason) rejects with an
 * UNMARKED AbortError, so the SDK `cause` would be unmarked and the classifier
 * would fatally kill a post-ready worker. Minting a fresh fence error per
 * controller keeps the reason identity tied to the specific aborted request.
 */
export function abortForFence(controller: AbortController): void {
  controller.abort(fenceError());
}

/**
 * Decode whether a request target is the SDK's optional FULL-budget snapshot
 * upload (`upload()` -> `POST /upload-user-file`). For the COMMIT worker only:
 * when `role` is "commit" and the request path ends with `/upload-user-file`, the
 * request is a hidden full-budget re-upload that this importer never needs (the
 * public CRDT `/sync/sync` endpoint is what actually commits staged changes and
 * MUST stay allowed). A request whose URL cannot be resolved (malformed or
 * relative garbage) is treated as an upload so the commit worker fails CLOSED
 * (a static `fenceError`) instead of leaking a raw URL-parse error into the SDK.
 * `Request` objects, absolute/relative strings, and `URL` objects are all
 * accepted; nothing is interpolated or logged.
 */
export function isCommitSnapshotUpload(input: Request | string | URL, role: string): boolean {
  if (role !== "commit") return false;
  let url: URL;
  try {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof Request
          ? input.url
          : input.toString();
    url = new URL(raw, "http://localhost");
  } catch {
    // Unparseable: deny it so a broken request can never trigger a full upload.
    return true;
  }
  return url.pathname.endsWith("/upload-user-file");
}

(globalThis as { fetch: typeof fetch }).fetch = (
  input: Request | string | URL,
  init?: RequestInit,
): Promise<Response> => {
  // COMMIT worker: deny the SDK's fire-and-forget FULL-budget snapshot upload
  // (`upload()` -> `/upload-user-file`) for the ENTIRE worker lifetime. This
  // importer never needs a full-budget re-upload, and the SDK's `upload()` already
  // swallows the denial (`upload().catch(() => {})`) so no hidden full-budget
  // upload can race or duplicate a commit. The rule is checked on EVERY call and
  // never toggled on/off after a metadata check (a delayed fire-and-forget
  // dispatch after ready still hits this same guard). The public CRDT sync
  // endpoint (`/sync/sync`) is NOT blocked, so the commit's staged CRDT upload
  // proceeds normally. Must reject BEFORE calling the real fetch so the SDK never
  // dispatches a snapshot request and no request-then-abort (too late) occurs.
  // `data` may be undefined when the module is loaded outside a worker (the
  // direct transport-fence unit tests), so it defaults to the staging role.
  const role = (data as SessionWorkerData | undefined)?.role ?? "staging";
  if (role === "commit" && isCommitSnapshotUpload(input, role)) {
    deniedFetches += 1;
    return Promise.reject(fenceError());
  }

  // Must reject BEFORE calling the real fetch while the fence is closed. The
  // SDK's `postBinary` turns the rejection into a `PostError("network-failure")`
  // and a subsequent auto-sync is harmless.
  if (!allowTransport) {
    deniedFetches += 1;
    return Promise.reject(fenceError());
  }

  // Track EVERY allowed transport with its OWN AbortController, merged with the
  // caller's abort signal (and any signal carried by a Request object), so that
  // closing the fence can abort responses mid-body and no background prepare
  // request continues transmitting after the staging worker reports ready.
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  if (input instanceof Request) signals.push(input.signal);
  if (init && init.signal) signals.push(init.signal as AbortSignal);
  signals.push(controller.signal);
  const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);

  realFetchCalls += 1;
  let result: Promise<Response>;
  if (input instanceof Request) {
    // The merged signal MUST be in the final second argument. Passing the
    // caller's `init` verbatim would let its own signal override the controller
    // we just merged, so a fence close could never abort this request.
    result = realFetch(new Request(input, { signal }), init ? { ...init, signal } : { signal });
  } else {
    result = realFetch(input, init ? { ...init, signal } : { signal });
  }
  activeFetches.add({ controller, promise: result });
  return result;
};

async function closeTransportFence(): Promise<void> {
  // Set the flag FIRST so any new call (e.g. an auto-sync after ready) is
  // denied, then abort every in-flight prepare controller and drain the active
  // fetch promises. Controllers stay registered until the fence is closed.
  allowTransport = false;
  for (const { controller } of activeFetches) {
    try {
      abortForFence(controller);
    } catch {
      // abort is best-effort
    }
  }
  await Promise.allSettled([...activeFetches].map((f) => f.promise));
  activeFetches.clear();
}

// A denied auto-sync leaves an unhandled rejection from `fullSync` (the SDK's
// `_fullSync` throws `PostError("network-failure")` when the fence denies the
// request, and the production auto-sync path schedules it via `setTimeout`
// without awaiting it). That is the ONLY rejection we deliberately swallow.
// Any other unhandled rejection means something genuinely went wrong, so we
// report a fixed static error and exit so the host fails rather than silently
// committing a partial/stale session.
function isNetworkFailure(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false;
  const r = reason as { reason?: unknown; code?: unknown };
  return r.reason === "network-failure" || r.code === "network-failure";
}

/**
 * Classify an unhandled rejection. `transportOpen` defaults to the live fence
 * state; tests may pass it explicitly to simulate a closed fence.
 */
export function classifyUnhandledRejection(
  reason: unknown,
  transportOpen = allowTransport,
): "expected" | "fatal" {
  if (!transportOpen && isNetworkFailure(reason)) {
    const cause = (reason as Error & { cause?: unknown }).cause;
    if (cause !== null && typeof cause === "object" && (cause as Record<symbol, unknown>)[FENCE_MARKER] === true) return "expected";
  }
  return "fatal";
}

process.on("unhandledRejection", (reason) => {
  if (classifyUnhandledRejection(reason) === "expected") return;
  // Unexpected: report a fixed static error (never the raw reason, which could
  // echo the credential) with an `unhandled` origin, and leave a nonzero exit
  // code so the host terminates. The diagnostic is the only SDK-derived value
  // that may surface; it never loosens any fatal check.
  post(
    errorResponse({
      id: -1,
      code: "actual_session_failed",
      origin: "unhandled",
      diagnostic: extractDiagnostic(reason),
    }),
  );
  process.exitCode = 1;
});

// ---------------------------------------------------------------------------
// SDK import must happen AFTER the shim is installed. A static `import` would be
// evaluated before the shim assignment (imports are hoisted), so we trigger the
// dynamic `import()` from the module body — which runs after the shim — and hold
// the resulting module in a promise the role functions await. This also avoids
// top-level `await`, which a CommonJS `require('tsx/cjs')` eval worker does not
// support.
// ---------------------------------------------------------------------------
let actual!: typeof ActualModuleType;
const sdkReady = import("@actual-app/api").then((m) => {
  actual = m;
});

const data = workerData as SessionWorkerData;

// Allowlisted error codes. Anything else collapses to a fixed generic code so a
// raw SDK message (which could echo the credential) never leaks. `decrypt-failure`
// is the key-test outcome for a wrong E2EE password.
const ALLOWED_CODES = new Set([
  "actual_session_failed",
  "network-failure",
  "network",
  "old-key-style",
  "budget-not-found",
  "missing-key",
  "decrypt-failure",
  "token-expired",
  "invalid-password",
]);

function toErrorCode(e: unknown): string {
  if (e instanceof Error) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && ALLOWED_CODES.has(code)) return code;
    // PostError instances carry `.reason`, not `.code`.
    const reason = (e as { reason?: unknown }).reason;
    if (typeof reason === "string" && ALLOWED_CODES.has(reason)) return reason;
  }
  return "actual_session_failed";
}

function errorWithCode(msg: string): Error {
  const e = new Error(msg);
  (e as { code?: string }).code = "actual_session_failed";
  return e;
}

// ---------------------------------------------------------------------------
// Local budget-read visibility barrier.
//
// The SDK's `get-budgets` handler enumerates the document dir and parses each
// budget's `metadata.json` with a non-atomic `readFile` + `JSON.parse`. A
// fire-and-forget `savePrefs` write can therefore briefly produce a partially
// written / unparseable metadata file, which the handler silently drops (it
// returns `null` for that entry). The strict identity checks are correct, but a
// single snapshot read must not fail merely because the budget was momentarily
// invisible. `resolveLocalBudget` is a bounded LOCAL read barrier: it re-enumerates
// `get-budgets` until a single exact match appears (or a fixed deadline / read
// cap is hit), while any non-recoverable condition (malformed row, duplicate
// group, id mismatch, non-array result, rejected enumeration) fails IMMEDIATELY
// with a static error. It never retries a wrong identity, never repairs a group,
// and never falls back to a remote fetch. Only `get-budgets` is called; there is
// no provider / network call inside the helper.
//
// The diagnostic code for a persistent zero/deadline is the STATIC
// `metadata_not_ready`; it is added to the closed WorkerDiagnosticCode set but is
// NOT a new public `code` (the public code stays `actual_session_failed`).
// ---------------------------------------------------------------------------

/**
 * Normalize an optional cloud/key field: `undefined` / `null` / empty string are
 * all treated as "absent", anything else must be a non-empty string. Used ONLY
 * for equality checks, never for logging (so credentials never leak).
 */
function presentField(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

/** A present (non-undefined/null) optional field must be a non-empty string. */
function invalidOptionalField(v: unknown): boolean {
  if (v === undefined || v === null) return false;
  return !isNonEmptyString(v);
}

/** A static SDK failure with a fixed code and a static message (no dynamic
 *  path/group/id interpolation, so untrusted values never leak). */
function makeError(code: string): Error {
  const message = code === "actual_session_failed" ? "Actual session failed" : code;
  const e = new Error(message);
  (e as { code?: string }).code = code;
  return e;
}

function localBudgetMismatchError(label?: string): Error {
  const e = makeError("actual_session_failed");
  if (label !== undefined) (e as { mismatch?: string }).mismatch = label;
  return e;
}

/** A non-null, non-array plain object (the only shape any structured SDK message
 *  may legitimately take; rejects null, arrays, strings, primitives). */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Validate and clamp a caller-supplied bounded option. The aggressive caps are a
 * fail-closed ceiling: a value may only SHORTEN the constant, never extend it.
 * `undefined` keeps the default; a finite positive number is clamped to `cap`;
 * NaN / Infinity / zero / negative (or a non-number) throw a STATIC session
 * failure BEFORE any `get-budgets` call is made.
 */
function capOption(v: unknown, fallback: number, cap: number): number {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    throw makeError("actual_session_failed");
  }
  return Math.min(v, cap);
}

/** Persistent zero matches / deadline exceeded: static code + metadata diagnostic. */
function metadataNotReadyError(): Error {
  const e = makeError("actual_session_failed");
  (e as { reason?: string }).reason = "metadata_not_ready";
  return e;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type GetBudgetsOutcome =
  | { kind: "value"; value: unknown }
  | { kind: "rejected" }
  | { kind: "stalled" };

/**
 * Run one `get-budgets` enumeration bounded by `deadline`. Because the SDK
 * handler can itself stall (a wedged file call), the read is raced against a
 * single cleanup-cleared deadline timer that rejects/pops a "stalled" result, so
 * a stuck read cannot hang past the deadline. The timer is always cleared on
 * settle to avoid leaking.
 */
function boundedGetBudgets(
  send: (name: string, args?: unknown) => Promise<unknown>,
  deadline: number,
): Promise<GetBudgetsOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (outcome: GetBudgetsOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ kind: "stalled" });
    }, Math.max(0, deadline - performance.now()));
    send("get-budgets").then(
      (value) => settle({ kind: "value", value }),
      () => settle({ kind: "rejected" }),
    );
  });
}

/**
 * Boundedly resolve the single LOCAL budget whose `groupId` is exactly `groupId`.
 * Only `send('get-budgets')` is invoked beneath this function; there is no other
 * RPC / network path, so a retry never crosses the transport fence.
 *
 * - Zero matches: re-read after `min(intervalMs, remaining)`, up to the deadline
 *   and at most 21 reads. Persistent zero / deadline => `metadata_not_ready`.
 * - Any other condition fails IMMEDIATELY (never retried): a non-array result, a
 *   rejected enumeration, a malformed matching row (invalid non-empty
 *   id/group/cloud/encrypt fields), duplicate group ids (>1), or an `expectedId`
 *   mismatch.
 * - `timeoutMs` / `intervalMs` are strongly-bounded caps: only finite positive
 *   values are accepted and each is CLAMPED to at most 1000ms / 50ms, so a caller
 *   can only shorten the window, never extend it. NaN / Infinity / non-positive
 *   (or a non-number) throw a STATIC session failure BEFORE the first read.
 */
export async function resolveLocalBudget(
  send: (name: string, args?: unknown) => Promise<unknown>,
  groupId: string,
  expectedId?: string,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<LocalBudgetIdentity> {
  // Validate + clamp the caps up front so a malformed option fails closed before
  // any SDK call, and a huge value is trimmed to the constant ceiling.
  const timeoutMs = capOption(options.timeoutMs, 1000, 1000);
  const intervalMs = capOption(options.intervalMs, 50, 50);
  const deadline = performance.now() + timeoutMs;
  let reads = 0;

  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0 || reads >= 21) throw metadataNotReadyError();
    reads += 1;

    const outcome = await boundedGetBudgets(send, deadline);
    if (outcome.kind === "stalled") throw metadataNotReadyError();
    if (outcome.kind === "rejected") throw localBudgetMismatchError("enum-rejected");
    const budgets = outcome.value;
    if (!Array.isArray(budgets)) throw localBudgetMismatchError("enum-not-array");

    let matched: LocalBudgetIdentity | null = null;
    let matchCount = 0;
    for (const row of budgets) {
      if (row === null || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      if (r.groupId !== groupId) continue;
      matchCount += 1;
      if (matchCount === 1) {
        if (!isNonEmptyString(r.id) || !isNonEmptyString(r.groupId)) {
          throw localBudgetMismatchError("row-id-or-group-invalid");
        }
        if (invalidOptionalField(r.cloudFileId) || invalidOptionalField(r.encryptKeyId)) {
          throw localBudgetMismatchError("row-cloud-or-encrypt-invalid");
        }
        const cloud = presentField(r.cloudFileId);
        const encrypt = presentField(r.encryptKeyId);
        matched = {
          id: r.id,
          groupId: r.groupId,
          ...(cloud !== undefined ? { cloudFileId: cloud } : {}),
          ...(encrypt !== undefined ? { encryptKeyId: encrypt } : {}),
        };
      }
    }

    if (matchCount === 1 && matched !== null) {
      if (expectedId !== undefined && matched.id !== expectedId) throw localBudgetMismatchError("expected-id-mismatch");
      return matched;
    }
    if (matchCount === 0) {
      const waitMs = Math.min(intervalMs, Math.max(0, deadline - performance.now()));
      if (waitMs <= 0) throw metadataNotReadyError();
      await sleep(waitMs);
      continue;
    }
    throw localBudgetMismatchError("duplicate-group");
  }
}

/**
 * Fail-closed classification of a `key-test` response (worker-local pure
 * function, exported only so the deterministic tests can exercise it without a
 * live SDK - there is no new production hook and no external API change).
 *
 * The SDK returns `{}` on success or `{ error: { reason } }` on failure; it does
 * NOT throw. Any other shape is malformed and must be treated as a STATIC
 * failure, never falling through to load/sync:
 *   - undefined / null / a string / an array / a primitive => malformed;
 *   - an `error` key that is null / false / a string / an array / a non-string
 *     reason => malformed.
 * Returns the SDK failure `code` to surface, or `null` when the response is a
 * valid success.
 */
export function classifyKeyTestResult(result: unknown): string | null {
  if (!isPlainObject(result)) return "actual_session_failed";
  const err = result.error;
  if (err === undefined) return null; // `{}` (or `{error: undefined}`) => success
  if (!isPlainObject(err) || !isNonEmptyString(err.reason)) return "actual_session_failed";
  return err.reason === "network" || err.reason === "old-key-style" || err.reason === "decrypt-failure"
    ? err.reason
    : "actual_session_failed";
}

const CALLABLE_METHODS = new Set([
  "getTransactions",
  "getAccounts",
  "importTransactions",
  "updateTransaction",
  "deleteTransaction",
]);

function post(msg: unknown): void {
  // After `worker.terminate()` tears the port down, a late message-queue catch
  // or unhandled-rejection handler may still fire. Deliver if the port is alive,
  // otherwise drop silently (the host has already got its ack or no longer cares).
  if (parentPort) parentPort.postMessage(msg);
}

// Build a worker error response with an explicit `origin`, a validated `phase`
// (`opts.phase` when given, otherwise the worker's live `currentPhase`), and an
// optional static diagnostic code. Only validated closed-set members are ever
// attached; the host re-validates before surfacing them.
function errorResponse(opts: {
  id: number;
  code: string;
  origin: FailureOrigin;
  phase?: FailurePhase;
  diagnostic?: WorkerDiagnosticCode | undefined;
}): Record<string, unknown> {
  return {
    kind: "error",
    id: opts.id,
    code: opts.code,
    phase: opts.phase ?? currentPhase,
    origin: opts.origin,
    ...(opts.diagnostic !== undefined ? { diagnostic: opts.diagnostic } : {}),
  };
}

function commitErrorResponse(opts: {
  code: string;
  origin: FailureOrigin;
  phase?: FailurePhase;
  diagnostic?: WorkerDiagnosticCode | undefined;
}): Record<string, unknown> {
  return {
    kind: "commit-error",
    code: opts.code,
    phase: opts.phase ?? currentPhase,
    origin: opts.origin,
    ...(opts.diagnostic !== undefined ? { diagnostic: opts.diagnostic } : {}),
  };
}

let libHandle: { send: (name: string, args?: unknown) => Promise<unknown> } | null = null;

function downloadArgs(password: string | null): { password: string } | undefined {
  return password ? { password } : undefined;
}

async function runStaging(): Promise<void> {
  currentPhase = "prepare_init";
  await sdkReady;
  libHandle = (await actual.init(data.initOptions)) as unknown as {
    send: (name: string, args?: unknown) => Promise<unknown>;
  };
  currentPhase = "prepare_download";
  await actual.downloadBudget(data.budgetId, downloadArgs(data.encryptionPassword));

  // Close the transport fence IMMEDIATELY after downloadBudget, BEFORE the local
  // metadata read barrier. The budget is fully cached in plaintext by now, and
  // the read barrier re-enumerates `get-budgets` (a LOCAL filesystem walk) until
  // the budget is visible; that wait must never make an SDK network request, so
  // the fence is closed first.
  currentPhase = "fence_close";
  await closeTransportFence();

  // Resolve the single LOCAL budget for this Sync ID from the in-memory prefs
  // (never disk, never `{prefs}`) plus a bounded local enumeration. The loaded
  // prefs' id/group must match the connection exactly, and the enumerated LOCAL
  // snapshot must agree on cloudFileId/encryptKeyId; any mismatch or a budget
  // that is momentarily invisible (non-atomic metadata write) is handled here.
  currentPhase = "prepare_metadata";
  const rawPrefs = await libHandle.send("load-prefs");
  if (rawPrefs === null || typeof rawPrefs !== "object") throw localBudgetMismatchError("prefs-not-object");
  const prefs = rawPrefs as Record<string, unknown>;
  if (!isNonEmptyString(prefs.id)) throw localBudgetMismatchError("prefs-id-invalid");
  if (prefs.groupId !== data.budgetId) throw localBudgetMismatchError("prefs-group-mismatch");
  // Fail closed on RAW prefs fields BEFORE any `presentField` normalization: a
  // `null` is valid (unencrypted SKD omits/returns null), but a NUMBER / object /
  // empty string must reject rather than collapse to "absent".
  if (invalidOptionalField(prefs.cloudFileId) || invalidOptionalField(prefs.encryptKeyId)) {
    throw localBudgetMismatchError("prefs-raw-field-invalid");
  }
  const prefId: string = prefs.id as string;

  const sendBudget = (name: string, args?: unknown) => libHandle!.send(name, args);
  const identity = await resolveLocalBudget(sendBudget, data.budgetId, prefId);
  if (presentField(identity.cloudFileId) !== presentField(prefs.cloudFileId)) {
    throw localBudgetMismatchError("cloud-id-mismatch");
  }
  if (presentField(identity.encryptKeyId) !== presentField(prefs.encryptKeyId)) {
    throw localBudgetMismatchError("encrypt-id-mismatch");
  }
  const localBudgetId = identity.id;

  // Only THEN report ready (the host never launches the COMMIT worker until it
  // has the local id and the identity snapshot).
  currentPhase = "staging_ready";
  post({
    kind: "ready",
    localBudgetId,
    localBudgetIdentity: identity,
    fetchStats: { realFetchCalls, deniedFetches },
  });

  // RPC messages are run through a serialized promise tail so that a slow call
  // cannot be overtaken by a later call or by `close`: mutations land in order
  // and the close-budget barrier always waits for every pending mutation.
  let messageQueue: Promise<unknown> = Promise.resolve();
  parentPort!.on("message", (msg: unknown) => {
    messageQueue = messageQueue
      .then(() => handleStagingMessage(msg))
      .catch((err) => {
        // An unexpected handler failure must not break the queue; report a fixed
        // code (never the raw reason) and keep going, with the RPC phase label.
        post(
          errorResponse({ id: -1, code: toErrorCode(err), origin: "operation", phase: "staging_rpc", diagnostic: extractDiagnostic(err) }),
        );
      });
  });
}

async function handleStagingMessage(msg: unknown): Promise<void> {
  const m = msg as { kind?: unknown; id?: unknown; method?: unknown; args?: unknown };
  if (m.kind === "call") {
    const id = typeof m.id === "number" ? m.id : 0;
    const method = typeof m.method === "string" ? m.method : "";
    const args = Array.isArray(m.args) ? m.args : [];
    if (!CALLABLE_METHODS.has(method)) {
      post(errorResponse({ id, code: "actual_session_failed", origin: "operation", phase: "staging_rpc" }));
      return;
    }
    try {
      const fn = (actual as Record<string, unknown>)[method] as (
        ...a: unknown[]
      ) => Promise<unknown>;
      // Label the RPC phase before the SDK call so an unhandled rejection while
      // the call is in-flight is attributed to `staging_rpc`, not `staging_ready`.
      currentPhase = "staging_rpc";
      const value = await fn(...args);
      post({ kind: "ok", id, value });
    } catch (e) {
      post(
        errorResponse({ id, code: toErrorCode(e), origin: "operation", phase: "staging_rpc", diagnostic: extractDiagnostic(e) }),
      );
    }
    return;
  }

  if (m.kind === "close") {
    try {
      // Label the staging-close phase before the SDK call so an unhandled
      // rejection while it is in-flight is attributed to `staging_close`, not
      // `staging_ready`. (The COMMIT worker already labels its own close in
      // runCommit.)
      currentPhase = "staging_close";
      await libHandle!.send("close-budget");
      post({
        kind: "closed",
        fetchStats: { realFetchCalls, deniedFetches },
      });
    } catch (e) {
      // A failed close must not be treated as a success ack. Report a fixed code
      // (id -1 = fatal) so the host rejects the close barrier.
      post(
        errorResponse({ id: -1, code: toErrorCode(e), origin: "operation", phase: "staging_close", diagnostic: extractDiagnostic(e) }),
      );
    }
    return;
  }

  // Unknown command: host must fail everything, labelled with the live phase.
  post(errorResponse({ id: -1, code: "actual_session_failed", origin: "operation" }));
}

async function runCommit(): Promise<void> {
  try {
    currentPhase = "commit_init";
    await sdkReady;
    libHandle = (await actual.init(data.initOptions)) as unknown as {
      send: (name: string, args?: unknown) => Promise<unknown>;
    };
    const sendBudget = (name: string, args?: unknown) => libHandle!.send(name, args);

    // Verify the cached budget BEFORE the SDK could fall back to a remote fetch.
    // `resolveLocalBudget` re-enumerates LOCALLY (bounded) and rejects on any
    // non-recoverable condition: missing / momentarily-invisible budget
    // (metadata_not_ready), duplicate group ids, a malformed matching row, or an
    // id mismatch. No `actual.downloadBudget` is used anywhere in runCommit, so
    // the SDK never re-enumerates or silently re-downloads; `actual.loadBudget`
    // below only opens the EXACT local id.
    currentPhase = "commit_metadata";
    const identity = await resolveLocalBudget(sendBudget, data.budgetId, data.localBudgetId);

    // When the staging worker resolved the same identity it supplies a snapshot
    // (`expectedLocalBudget` is always set in production). Require id, group and
    // the normalized cloud/key fields to match EXACTLY; a change between staging
    // and commit is a failure (never repair the group, never fall back).
    if (data.expectedLocalBudget) {
      const exp = data.expectedLocalBudget;
      if (
        identity.id !== exp.id ||
        identity.groupId !== exp.groupId ||
        presentField(identity.cloudFileId) !== presentField(exp.cloudFileId) ||
        presentField(identity.encryptKeyId) !== presentField(exp.encryptKeyId)
      ) {
        throw localBudgetMismatchError();
      }
    }

    // E2EE key validation, done BEFORE any load/sync so a wrong password never
    // touches the database. The SDK's `key-test` returns `{}` on success or
    // `{ error: { reason } }`; it does NOT throw. The response is classified
    // fail-closed: any malformed shape (null / string / array / a non-object
    // `error`) is a STATIC failure, never falling through to load/sync.
    if (identity.encryptKeyId) {
      currentPhase = "commit_key";
      if (!isNonEmptyString(data.encryptionPassword)) throw makeError("missing-key");
      if (presentField(identity.cloudFileId) === undefined) throw localBudgetMismatchError();
      const keyResult = await libHandle.send("key-test", {
        cloudFileId: identity.cloudFileId,
        password: data.encryptionPassword,
      });
      const keyErrorCode = classifyKeyTestResult(keyResult);
      if (keyErrorCode !== null) throw makeError(keyErrorCode);
    }

    // Reopen the EXACT local id and re-check the freshly loaded prefs against the
    // validated snapshot INCLUDING encryption markers. This prevents the SDK's
    // silent fresh remote-download fallback if the metadata changed between the
    // validation above and the load.
    currentPhase = "commit_load";
    await actual.loadBudget(identity.id);
    const rawPrefs = await libHandle.send("load-prefs");
    if (rawPrefs === null || typeof rawPrefs !== "object") throw localBudgetMismatchError();
    const prefs = rawPrefs as Record<string, unknown>;
    // Fail closed on RAW post-load prefs BEFORE the `presentField` comparison: a
    // `null` encryptKeyId/cloudFileId is valid (unencrypted budget), but a NUMBER /
    // object / empty string means the identity drifted and must reject (never
    // repair, never silently re-download) even though it would compare equal
    // after normalization.
    if (invalidOptionalField(prefs.cloudFileId) || invalidOptionalField(prefs.encryptKeyId)) {
      throw localBudgetMismatchError();
    }
    if (
      prefs.id !== identity.id ||
      prefs.groupId !== identity.groupId ||
      presentField(prefs.cloudFileId) !== presentField(identity.cloudFileId) ||
      presentField(prefs.encryptKeyId) !== presentField(identity.encryptKeyId)
    ) {
      throw localBudgetMismatchError();
    }

    // Explicit public sync. `actual.sync()` force-enables syncing and throws on a
    // sync error (`result.error`), so reaching here is a genuine success.
    currentPhase = "commit_sync";
    await actual.sync();
    currentPhase = "commit_close";
    await libHandle.send("close-budget");
    post({ kind: "commit-ok" });
  } catch (e) {
    post(commitErrorResponse({ code: toErrorCode(e), origin: "operation", diagnostic: extractDiagnostic(e) }));
  }
}

// Never run the role on a main-thread import (e.g. from a unit test that
// imports `classifyUnhandledRejection`): there `parentPort` is null.
const isWorker = parentPort !== null;

// No top-level `await`: run the role as a fire-and-forget IIFE whose errors are
// caught and reported to the host. The event loop is kept alive by the parent
// port message listeners (staging) or the commit posting its ack.
void (async () => {
  if (!isWorker) return;
  try {
    if (data.role === "commit") {
      await runCommit();
    } else {
      await runStaging();
    }
  } catch (e) {
    // An unexpected top-level failure (e.g. prepare error): report it so the host
    // rejects rather than hangs, then exit nonzero so a `exit` listener also fires.
    const code = toErrorCode(e);
    try {
      post(errorResponse({ id: -1, code, origin: "operation", diagnostic: extractDiagnostic(e) }));
    } catch {
      // parentPort may already be gone
    }
    process.exitCode = 1;
  }
})();

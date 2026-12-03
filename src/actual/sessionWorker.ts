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

(globalThis as { fetch: typeof fetch }).fetch = (
  input: Request | string | URL,
  init?: RequestInit,
): Promise<Response> => {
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

  // Resolve the single LOCAL budget id for this Sync ID. downloadBudget's cached
  // path is keyed on groupId, and a later COMMIT worker must reopen the SAME
  // local cache, so we require exactly one local budget with this groupId.
  currentPhase = "prepare_metadata";
  const budgets = (await libHandle.send("get-budgets")) as Array<{
    id?: unknown;
    groupId?: unknown;
  }>;
  const matches = budgets.filter((b) => b.groupId === data.budgetId);
  if (matches.length !== 1) {
    throw errorWithCode(
      `Expected exactly one local budget for sync id "${data.budgetId}", found ${matches.length}`,
    );
  }
  const localBudgetId = matches[0]!.id;
  if (typeof localBudgetId !== "string" || localBudgetId.length === 0) {
    throw errorWithCode(`Local budget id for "${data.budgetId}" is not a non-empty string`);
  }

  // Close the fence and only THEN report ready (the host never launches the
  // COMMIT worker until it has the local id, so no prepare request can cross
  // the boundary).
  currentPhase = "fence_close";
  await closeTransportFence();
  currentPhase = "staging_ready";
  post({
    kind: "ready",
    localBudgetId,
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

    // Verify the cached budget BEFORE the SDK's downloadBudget falls back to a
    // remote fetch. If the local cache is missing or belongs to a different
    // group, downloadBudget would silently download a fresh empty budget. A
    // mismatched id here is a fixed failure (no cached reopen). Crucially we
    // use `filter`, NOT `.some`, because the SDK's own downloadBudget picks the
    // FIRST local budget matching the groupId; if duplicate groupIds exist the
    // commit must refuse rather than let the SDK select a possibly-wrong one.
    currentPhase = "commit_metadata";
    const budgets = (await libHandle.send("get-budgets")) as Array<{
      id?: unknown;
      groupId?: unknown;
    }>;
    const matches = budgets.filter((b) => b.groupId === data.budgetId);
    const found = matches.length === 1 && matches[0]!.id === data.localBudgetId;
    if (!found) {
      post(commitErrorResponse({ code: "actual_session_failed", origin: "operation" }));
      return;
    }

    // Cached reopen + explicit public sync. Both the SDK's downloadBudget and
    // public sync throw on sync errors; neither returns a `{error}` to inspect
    // (that is `raw session.send('sync')`), so reaching here means a genuine
    // success.
    currentPhase = "commit_download";
    await actual.downloadBudget(data.budgetId, downloadArgs(data.encryptionPassword));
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

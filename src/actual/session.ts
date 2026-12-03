import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { buildInitOptions, poisonActualSession } from "./client.js";
import type { ActualApi, ActualConnection } from "./client.js";

export const SESSION_ERROR_CODE = "actual_session_failed";
export const CLEANUP_ERROR_CODE = "actual_session_cleanup_failed";
export const SESSION_DIR_PREFIX = "actual-session-";

export const CALLABLE_METHODS = [
  "getTransactions",
  "getAccounts",
  "importTransactions",
  "updateTransaction",
  "deleteTransaction",
] as const;
export type CallableMethod = (typeof CALLABLE_METHODS)[number];

export type SessionFetchStats = {
  realFetchCalls: number;
  deniedFetches: number;
};

export type SessionWorkerData = {
  role: "staging" | "commit";
  /** Online init config (server URL + credential + session dir). */
  initOptions: Parameters<typeof import("@actual-app/api").init>[0];
  /** The budget's Sync ID (groupId) to download / reopen. */
  budgetId: string;
  encryptionPassword: string | null;
  /** Plaintext per-run cache dir the budget is stored under. */
  sessionDir: string;
  /** Commit only: the exact local budget id resolved during staging. */
  localBudgetId?: string;
};

export type ReadyInfo = {
  localBudgetId: string;
  fetchStats: SessionFetchStats;
};

/** A cleanup failure (wipe / worker close / terminate) after a session run. */
export class ActualSessionCleanupError extends Error {
  readonly code: string = CLEANUP_ERROR_CODE;
  constructor(message = "Actual session cleanup failed") {
    super(message);
    this.name = "ActualSessionCleanupError";
  }
}

function cleanupError(): ActualSessionCleanupError {
  return new ActualSessionCleanupError();
}

function rpcError(code: string): Error {
  const e = new Error(code === SESSION_ERROR_CODE ? "Actual session failed" : code);
  (e as { code?: string }).code = code;
  return e;
}

// ---------------------------------------------------------------------------
// Worker entry resolution.
//
// When running from TypeScript (tsx) the worker_threads main script does not
// inherit the --import tsx loader, so the worker file is bootstrapped with
// `require('tsx/cjs'); require(<worker.ts>)` in an `eval` worker. In the built
// output the entry is the plain compiled `sessionWorker.js` ESM worker.
// ---------------------------------------------------------------------------
const _selfPath = fileURLToPath(import.meta.url);
const _entrySpec = _selfPath.endsWith(".ts")
  ? {
      eval: true,
      code: `require("tsx/cjs"); require(${JSON.stringify(
        path.join(path.dirname(_selfPath), "sessionWorker.ts"),
      )});`,
    }
  : { eval: false, code: path.join(path.dirname(_selfPath), "sessionWorker.js") };

/** Minimal explicit environment. No `...process.env` spread, so an inherited
 *  `ACTUAL_SERVER_URL` or credential never leaks into the worker and cannot
 *  silently override the connection's own auth. */
export function sessionWorkerEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: process.env.LANG ?? "C.UTF-8",
    TZ: process.env.TZ ?? "UTC",
    // Escape the SDK "test" fast-paths (which would make scheduleFullSync AWAIT
    // a denied auto-sync and surface it as a post-mutation error). In production
    // mode auto-sync is a fire-and-forget timer that the fence denies.
    NODE_ENV: "production",
  };
}

let sessionTimeoutMs = 120_000;

/** Override the hard phase/RPC deadline (production default 120s). Extracted so
 *  tests can exercise the timeout path without waiting two minutes. */
export function setSessionTimeoutMs(ms: number): void {
  sessionTimeoutMs = ms;
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type WorkerMessage =
  | { kind: "ready"; localBudgetId: string; fetchStats: SessionFetchStats }
  | { kind: "commit-ok" }
  | { kind: "commit-error"; code: string }
  | { kind: "ok"; id: number; value: unknown }
  | { kind: "error"; id: number; code: string }
  | { kind: "closed"; fetchStats: SessionFetchStats };

/**
 * Host-side client for one staged/commit worker.
 *
 * Hard timeout budget: every phase (ready, commit ack, close ack, and each RPC)
 * is bounded at `sessionTimeoutMs`. On expiry the whole client fails with a
 * fixed static error and the worker is terminated, so a stalled SDK request can
 * never keep the singleton alive or leak plaintext cache. The close barrier only
 * resolves on a genuine `closed` ack from the worker; a timeout or a worker exit
 * BEFORE that ack rejects the close (static cleanup error), which prevents the
 * host from proceeding into commit with an un-acknowledged staging close.
 */
export class SessionWorkerClient {
  private readonly worker: Worker;
  private readonly role: "staging" | "commit";
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private exited = false;
  private closed = false;
  private closedAck = false;
  private failed = false;
  private closePromise: Promise<void> | null = null;
  private terminatePromise: Promise<void> | null = null;

  private readyResolve!: (v: ReadyInfo) => void;
  private readyReject!: (e: Error) => void;
  private readonly readyPromise: Promise<ReadyInfo>;

  private commitResolve!: () => void;
  private commitReject!: (e: Error) => void;
  private readonly commitPromise: Promise<void>;

  private closedResolve!: () => void;
  private closedReject!: (e: Error) => void;
  private readonly closedPromise: Promise<void>;

  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private commitTimer: ReturnType<typeof setTimeout> | null = null;
  private closedTimer: ReturnType<typeof setTimeout> | null = null;

  private _readyStats: SessionFetchStats | null = null;
  private _closedStats: SessionFetchStats | null = null;

  /** Fetch stats captured when the worker reported ready (after fence close). */
  get readyStats(): SessionFetchStats | null {
    return this._readyStats;
  }

  /** Fetch stats captured when the worker confirmed close-budget. */
  get closedStats(): SessionFetchStats | null {
    return this._closedStats;
  }

  constructor(worker: Worker, role: "staging" | "commit") {
    this.worker = worker;
    this.role = role;
    this.readyPromise = new Promise<ReadyInfo>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.commitPromise = new Promise<void>((resolve, reject) => {
      this.commitResolve = resolve;
      this.commitReject = reject;
    });
    this.closedPromise = new Promise<void>((resolve, reject) => {
      this.closedResolve = resolve;
      this.closedReject = reject;
    });
    // A worker that fails after the staging `ready` / commit ack would otherwise
    // leave an unobserved rejection (the lifecycle may not await both promises).
    // The same applies to the close promise: a failed worker's exit rejects it
    // even when `doClose` short-circuited and stopped awaiting it.
    void this.readyPromise.catch(() => {});
    void this.commitPromise.catch(() => {});
    void this.closedPromise.catch(() => {});

    // Bound the relevant phase. This is a construction-time deadline, cleared on
    // the matching ack (ready / commit-ok) so a long-running `fn` is not affected.
    if (role === "commit") {
      this.commitTimer = setTimeout(() => this.onPhaseTimeout(), sessionTimeoutMs);
    } else {
      this.readyTimer = setTimeout(() => this.onPhaseTimeout(), sessionTimeoutMs);
    }

    worker.on("message", (msg: unknown) => this.onMessage(msg));
    worker.on("error", (err: Error) => this.onWorkerError(err));
    worker.on("exit", (code: number) => this.onWorkerExit(code));
  }

  /** Resolves after the staging worker has prepared the budget and closed the
   *  transport fence; rejects if the worker failed before ready. */
  waitReady(): Promise<ReadyInfo> {
    return this.readyPromise;
  }

  /** Resolves only on a genuine commit success; rejects on any error. */
  waitCommit(): Promise<void> {
    return this.commitPromise;
  }

  /** Issue an allowlisted RPC call against the staging worker. */
  call<T>(method: CallableMethod, args: unknown[] = []): Promise<T> {
    // Once close has begun (or the worker exited) the session is not accept new
    // calls; reject them immediately rather than queue behind a closed budget.
    if (this.closed || this.exited) {
      return Promise.reject(rpcError(SESSION_ERROR_CODE));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A stalled RPC must not just reject this one call: the worker may be
        // wedged, so fail everything and terminate it with a fixed static error.
        this.failAll(rpcError(SESSION_ERROR_CODE));
        void this.terminateWorker();
      }, sessionTimeoutMs);
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      try {
        this.worker.postMessage({ kind: "call", id, method, args });
      } catch {
        // postMessage failure is fatal and carries no useful message.
        this.failAll(rpcError(SESSION_ERROR_CODE));
        void this.terminateWorker();
      }
    });
  }

  /** Close the budget, terminate the worker, await exit. Idempotent. */
  close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.doClose();
    }
    return this.closePromise;
  }

  private async doClose(): Promise<void> {
    // Disallow any new call after close begins; pending mutations already posted
    // are serialized on the worker side and complete before close is handled.
    this.closed = true;
    try {
      // A worker that already fatally failed or fully exited has no genuine
      // `closed` ack coming, so the close barrier must FAIL (cleanup) rather than
      // pass through. The success path therefore always requires a real ack.
      if (this.failed || this.exited) throw rpcError(CLEANUP_ERROR_CODE);
      {
        this.closedTimer = setTimeout(() => {
          // No real `closed` ack within the deadline: fail the close barrier.
          this.closedReject(rpcError(CLEANUP_ERROR_CODE));
          this.failAll(rpcError(CLEANUP_ERROR_CODE));
        }, sessionTimeoutMs);
        this.worker.postMessage({ kind: "close" });
        // Resolves ONLY on a genuine `closed` ack; rejects on timeout or an
        // exit-before-ack (handled in onWorkerExit), never a synthetic success.
        await this.closedPromise;
        clearTimeout(this.closedTimer);
        this.closedTimer = null;
      }
    } finally {
      await this.terminateWorker();
    }
  }

  /** Force-terminate without sending close (used after a commit ack). */
  terminateWorker(): Promise<void> {
    if (!this.terminatePromise) {
      this.terminatePromise = this.doTerminate();
    }
    return this.terminatePromise;
  }

  private async doTerminate(): Promise<void> {
    if (this.exited) return;
    await this.worker.terminate();
    this.exited = true;
  }

  // -- internal handlers -----------------------------------------------------

  private onPhaseTimeout(): void {
    // A phase walked past its deadline: fail everything with a fixed static code
    // and terminate the worker so the cache does not linger in plaintext.
    this.failAll(rpcError(SESSION_ERROR_CODE));
    void this.terminateWorker();
  }

  private onMessage(msg: unknown): void {
    const m = msg as WorkerMessage;
    switch (m.kind) {
      case "ready": {
        if (this.readyTimer) {
          clearTimeout(this.readyTimer);
          this.readyTimer = null;
        }
        if (typeof m.localBudgetId !== "string" || m.localBudgetId.length === 0) {
          this.failAll(rpcError(SESSION_ERROR_CODE));
          return;
        }
        this._readyStats = m.fetchStats;
        this.readyResolve({ localBudgetId: m.localBudgetId, fetchStats: m.fetchStats });
        return;
      }
      case "commit-ok": {
        if (this.commitTimer) {
          clearTimeout(this.commitTimer);
          this.commitTimer = null;
        }
        this.commitResolve();
        return;
      }
      case "commit-error": {
        if (this.commitTimer) {
          clearTimeout(this.commitTimer);
          this.commitTimer = null;
        }
        this.commitReject(rpcError(m.code));
        return;
      }
      case "ok": {
        this.resolveResponse(m.id, (req) => req.resolve(m.value));
        return;
      }
      case "error": {
        // A `-1` id is a FATAL worker error (prepare/download/boot failure or an
        // unexpected handler error). Treat it as phase failure and reject ready /
        // commit with the SPECIFIC code the worker reported — never collapse it to
        // the generic session error, which would hide e.g. a wrong E2EE password
        // ("missing-key" / "decrypt-failure"). Any nonzero id is a per-call RPC
        // rejection.
        if (m.id === -1) {
          this.failAll(rpcError(m.code));
          return;
        }
        this.resolveResponse(m.id, (req) => req.reject(rpcError(m.code)));
        return;
      }
      case "closed": {
        if (this.closedTimer) {
          clearTimeout(this.closedTimer);
          this.closedTimer = null;
        }
        this.closedAck = true;
        this._closedStats = m.fetchStats;
        this.closedResolve();
        return;
      }
      default: {
        this.failAll(rpcError(SESSION_ERROR_CODE));
      }
    }
  }

  private resolveResponse(
    id: number,
    apply: (req: PendingRequest) => void,
  ): void {
    const req = this.pending.get(id);
    if (!req) {
      // Unsolicited, wrong-id, or a fatal id (-1) from the worker: fail everything.
      this.failAll(rpcError(SESSION_ERROR_CODE));
      return;
    }
    this.pending.delete(id);
    clearTimeout(req.timer);
    apply(req);
  }

  private onWorkerError(_err: Error): void {
    // Never propagate the raw worker error (which could echo the credential);
    // collapse to a fixed static error and terminate the worker.
    this.failAll(rpcError(SESSION_ERROR_CODE));
  }

  private onWorkerExit(_code: number): void {
    this.exited = true;
    // Only a close we actually requested can reject the close barrier. The commit
    // worker is terminated (never asked to close), so its closedPromise must not
    // be rejected on exit. A worker exit BEFORE the genuine `closed` ack is an
    // un-confirmed close and must fail the close barrier (static cleanup error)
    // so the host never treats it as success.
    if (this.closed && !this.closedAck) {
      this.closedReject(rpcError(CLEANUP_ERROR_CODE));
    }
    this.failAll(rpcError(SESSION_ERROR_CODE));
  }

  private failAll(error: Error): void {
    if (this.failed) return;
    this.failed = true;
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    if (this.commitTimer) {
      clearTimeout(this.commitTimer);
      this.commitTimer = null;
    }
    if (this.closedTimer) {
      clearTimeout(this.closedTimer);
      this.closedTimer = null;
    }
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(error);
    }
    this.pending.clear();
    this.readyReject(error);
    this.commitReject(error);
    if (this.closed && !this.closedAck) this.closedReject(error);
    void this.terminateWorker();
  }
}

export function spawnSessionWorker(
  data: SessionWorkerData,
): SessionWorkerClient {
  const worker = _entrySpec.eval
    ? new Worker(_entrySpec.code, {
        eval: true,
        workerData: data,
        env: sessionWorkerEnv(),
      })
    : new Worker(_entrySpec.code, {
        workerData: data,
        env: sessionWorkerEnv(),
      });
  return new SessionWorkerClient(worker, data.role);
}

export function buildStagingData(conn: ActualConnection, sessionDir: string): SessionWorkerData {
  return {
    role: "staging",
    initOptions: buildInitOptions(conn, sessionDir),
    budgetId: conn.budgetId,
    encryptionPassword: conn.encryptionPassword,
    sessionDir,
  };
}

export function buildCommitData(
  conn: ActualConnection,
  sessionDir: string,
  localBudgetId: string,
): SessionWorkerData {
  return {
    role: "commit",
    initOptions: buildInitOptions(conn, sessionDir),
    budgetId: conn.budgetId,
    encryptionPassword: conn.encryptionPassword,
    sessionDir,
    localBudgetId,
  };
}

/** The 5 typed RPC wrappers the in-session `fn` is allowed to call. */
export function buildSessionApi(client: SessionWorkerClient): ActualApi {
  const api = {
    getTransactions: (accountId: string, startDate: string, endDate: string) =>
      client.call("getTransactions", [accountId, startDate, endDate]),
    getAccounts: () => client.call("getAccounts"),
    importTransactions: (...args: unknown[]) =>
      client.call("importTransactions", args),
    updateTransaction: (...args: unknown[]) =>
      client.call("updateTransaction", args),
    deleteTransaction: (...args: unknown[]) =>
      client.call("deleteTransaction", args),
  } as unknown as ActualApi;
  return api;
}

/**
 * Run `fn` against a budget in an isolated worker-delimited Actual lifecycle.
 *
 * Two isolated worker lifetimes are used, sharing the same unique per-run
 * plaintext cache dir (`sessionDir`), which is wiped in `finally` and never
 * reused after a failure:
 *
 *  - STAGING worker: online init + download + resolve the local budget id, then
 *    close the transport fence and run `fn`'s typed RPC against the budget kept
 *    in SDK "enabled" mode. Mutations apply to both SQLite and `messages_crdt`.
 *    `close-budget`, then terminate + await exit BEFORE the guard / commit / wipe,
 *    so an in-flight auto-sync timer cannot cross into the commit.
 *  - HOST GUARD (`beforeSync`): if it throws, no commit worker is launched and
 *    the cached run is wiped; the primary error identity is preserved.
 *  - COMMIT worker: a NEW instance that verifies the local cache still holds the
 *    exact local id AND group, then calls the cached downloadBudget + public
 *    `sync()` + close-budget + ack. Any failure (or worker crash/timeout) means
 *    no ack, so the host throws and the journal is retained.
 *
 * No SDK `shutdown()` (which implies a sync) is ever called; `close-budget` is
 * used instead. This is an SDK-specific transport fence, not a network sandbox.
 */
export async function runIsolatedActualSession<T>(
  conn: ActualConnection,
  fn: (api: ActualApi) => Promise<T>,
  beforeSync?: () => void | Promise<void>,
): Promise<T> {
  fs.mkdirSync(conn.cacheDir, { recursive: true });
  const sessionDir = fs.mkdtempSync(path.join(conn.cacheDir, SESSION_DIR_PREFIX));

  let cleanupFailed = false;
  const failCleanup = () => {
    cleanupFailed = true;
  };

  let staging: SessionWorkerClient | null = null;
  let commit: SessionWorkerClient | null = null;
  let primary: unknown;
  let succeeded = false;
  let result: T | undefined;

  try {
    staging = spawnSessionWorker(buildStagingData(conn, sessionDir));
    const ready = await staging.waitReady();

    result = await fn(buildSessionApi(staging));

    // Close + terminate the staging worker BEFORE the guard / commit / wipe so
    // its auto-sync timer cannot cross into the next lifecycle.
    try {
      await staging.close();
    } catch (err) {
      failCleanup();
      throw err;
    }
    staging = null;

    if (beforeSync !== undefined) await beforeSync();

    commit = spawnSessionWorker(buildCommitData(conn, sessionDir, ready.localBudgetId));
    await commit.waitCommit();
    // Await the commit worker's actual exit BEFORE declaring success and wiping,
    // so its SQLite writes are durable and no live thread is orphaned. A
    // termination failure aborts the run and poisons the cache cleanup.
    try {
      await commit.terminateWorker();
    } catch (err) {
      failCleanup();
      throw err;
    }
    commit = null;
    succeeded = true;
  } catch (err) {
    primary = err;
  } finally {
    if (staging) {
      try {
        await staging.terminateWorker();
      } catch {
        failCleanup();
      }
      staging = null;
    }
    if (commit) {
      try {
        await commit.terminateWorker();
      } catch {
        failCleanup();
      }
      commit = null;
    }
    try {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    } catch {
      failCleanup();
    }
    if (cleanupFailed) poisonActualSession();
  }

  // Cleanup failure takes PRIORITY over a success ack: if the wipe/terminate
  // failed we must not report success (a subsequent run could reuse a stale
  // cache), so throw the static cleanup error. A primary failure keeps its own
  // identity; the poison flag still records that the cache may be dirty.
  if (primary !== undefined) throw primary;
  if (cleanupFailed) throw cleanupError();
  if (succeeded) return result as T;
  // Should not be reachable: guard against an undefined error path.
  throw new Error("Actual session finished unexpectedly");
}

import fs from "node:fs";
import path from "node:path";

import * as actual from "@actual-app/api";

import { config } from "../config.js";
import { decrypt } from "../crypto/tokens.js";
import { canonicalServerUrl } from "./serverUrl.js";
import { runIsolatedActualSession } from "./session.js";
import type { ProfileRow } from "../db/queries.js";

export type ActualApi = typeof actual;

export type ActualConnection = {
  serverUrl: string;
  /** Which credential is in `credential`: a server password or an API key. */
  authMethod: "password" | "apikey";
  /** Decrypted server password (password mode) or server API key (apikey mode). */
  credential: string;
  budgetId: string;
  encryptionPassword: string | null;
  cacheDir: string;
};

let inFlight = false;

// A session whose cache dir / worker could not be cleaned up poisons the
// singleton: every subsequent withActual / listBudgets call is refused until the
// process restarts. This is a client-owned flag; there is no way to reset it
// over HTTP.
let sessionPoisoned = false;

export function poisonActualSession(): void {
  sessionPoisoned = true;
}

function assertSessionHealthy(): void {
  if (sessionPoisoned) {
    const err = new Error("Actual session cleanup failed; restart required.");
    (err as { code?: string }).code = "actual_session_cleanup_failed";
    throw err;
  }
}

export function profileCacheDir(profileId: number): string {
  return path.join(config.ACTUAL_CACHE_DIR, String(profileId));
}

/** Build a connection (with decrypted secrets) from a stored profile row. */
export function connectionForProfile(profile: ProfileRow): ActualConnection {
  return {
    serverUrl: profile.server_url,
    authMethod: profile.auth_method,
    credential: decrypt(profile.server_password_enc),
    budgetId: profile.budget_id,
    encryptionPassword: profile.encryption_password_enc
      ? decrypt(profile.encryption_password_enc)
      : null,
    cacheDir: profileCacheDir(profile.id),
  };
}

type ActualAuthInput = {
  serverUrl: string;
  authMethod: "password" | "apikey";
  credential: string;
};

/**
 * Build the `actual.init` options for a connection. Exactly one credential is
 * set: `password` in password mode, `sessionToken` in API-key mode — never
 * both. The @actual-app/api `InitConfig` union marks each `?: never`, so a
 * config carrying both would be rejected; we intentionally send exactly one.
 * `verbose: false` suppresses the SDK's per-call console output, so the
 * plaintext credential is never written to stdout/stderr during a sync.
 */
export function buildInitOptions(
  conn: ActualAuthInput,
  cacheDir: string,
): Parameters<typeof actual.init>[0] {
  const base = { serverURL: conn.authMethod === "apikey" ? canonicalServerUrl(conn.serverUrl) : conn.serverUrl, dataDir: cacheDir, verbose: false };
  if (conn.authMethod === "apikey") {
    return { ...base, sessionToken: conn.credential };
  }
  return { ...base, password: conn.credential };
}

export type BudgetSummary = { syncId: string; name: string; hasKey: boolean };

/** Teardown for the injected-fake branch: close the budget via the send-capable
 *  handle returned by `init` when available, otherwise fall back to `shutdown`.
 *  The host never calls the SDK `shutdown()` (which implies a sync) on the real
 *  path; this fallback only exists for a test fake that returns no handle. */
async function closeApiTeardown(lib: unknown, api: ActualApi): Promise<void> {
  const handle = lib as { send?: (name: string, args?: unknown) => Promise<unknown> } | null;
  if (handle && typeof handle.send === "function") {
    await handle.send("close-budget");
    return;
  }
  if (typeof api.shutdown === "function") await api.shutdown();
}

/**
 * List the budgets available on an Actual server (name + Sync ID). Only needs
 * server auth — no budget download. Used to offer a budget dropdown when
 * creating a profile. Serialized via the same singleton guard as syncs.
 */
export async function listBudgets(
  conn: {
    serverUrl: string;
    authMethod: "password" | "apikey";
    credential: string;
    cacheDir: string;
  },
  api: ActualApi = actual,
): Promise<BudgetSummary[]> {
  assertSessionHealthy();
  if (inFlight) {
    throw new Error("Actual client busy — try again in a moment.");
  }
  inFlight = true;
  fs.mkdirSync(conn.cacheDir, { recursive: true });
  let lib: unknown;
  try {
    lib = await api.init(buildInitOptions(conn, conn.cacheDir));
    // Actual's "Sync ID" (what downloadBudget matches on) is the budget's
    // groupId, NOT cloudFileId. See @actual-app/api downloadBudget:
    //   (await getBudgets()).find((b) => b.groupId === syncId)
    const files = (await api.getBudgets()) as Array<{
      groupId?: string | null;
      name?: string;
      hasKey?: boolean;
    }>;
    return files
      .filter((f): f is { groupId: string; name?: string; hasKey?: boolean } => Boolean(f.groupId))
      .map((f) => ({ syncId: f.groupId, name: f.name ?? f.groupId, hasKey: Boolean(f.hasKey) }));
  } finally {
    try {
      await closeApiTeardown(lib, api);
    } catch {
      // non-fatal
    }
    try {
      fs.rmSync(conn.cacheDir, { recursive: true, force: true });
    } catch {
      // best-effort
    }
    inFlight = false;
  }
}

/**
 * Run `fn` against an initialized Actual client for a specific profile's budget.
 *
 * In production (`api === actual`) the run is isolated in two worker lifetimes
 * (a staging worker that downloads and fences the transport, then a commit
 * worker that reopens the cached budget and uploads only after `beforeSync`
 * approves). An injected fake API (used by tests) runs the previous in-process
 * sequential path so the call signature is fully preserved.
 */
export async function withActual<T>(
  conn: ActualConnection,
  fn: (api: ActualApi) => Promise<T>,
  api: ActualApi = actual,
  /** Runs immediately before the terminal `api.sync()`. A thrown error
   *  (e.g. a Transactions-disable gatehook) aborts the sync write and the
   *  returned value is discarded, so an in-flight disable detected at the last
   *  moment cannot advance a watermark that was cleared by `fn`. */
  beforeSync?: () => void | Promise<void>,
): Promise<T> {
  assertSessionHealthy();
  if (inFlight) {
    throw new Error(
      "Actual client busy — another sync is in progress. Try again in a moment.",
    );
  }
  inFlight = true;

  try {
    if (api === actual) {
      return await runIsolatedActualSession(conn, fn, beforeSync);
    }

    // Injected fake API: preserve the previous in-process behavior so tests can
    // drive the call sequence. A send-capable handle is teardown via close-budget.
    fs.mkdirSync(conn.cacheDir, { recursive: true });
    let lib: unknown;
    try {
      lib = await api.init(buildInitOptions(conn, conn.cacheDir));

      if (conn.encryptionPassword && conn.encryptionPassword.length > 0) {
        await api.downloadBudget(conn.budgetId, { password: conn.encryptionPassword });
      } else {
        await api.downloadBudget(conn.budgetId);
      }

      const result = await fn(api);

      if (beforeSync !== undefined) await beforeSync();

      await api.sync();
      return result;
    } finally {
      try {
        await closeApiTeardown(lib, api);
      } catch {
        // teardown errors are non-fatal; we're tearing down anyway
      }
      // Wipe the plaintext budget cache so it does not persist between syncs.
      try {
        fs.rmSync(conn.cacheDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  } finally {
    inFlight = false;
  }
}

import fs from "node:fs";
import path from "node:path";

import * as actual from "@actual-app/api";

import { config } from "../config.js";
import { decrypt } from "../crypto/tokens.js";
import { canonicalServerUrl } from "./serverUrl.js";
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
  if (inFlight) {
    throw new Error("Actual client busy — try again in a moment.");
  }
  inFlight = true;
  fs.mkdirSync(conn.cacheDir, { recursive: true });
  try {
    await api.init(buildInitOptions(conn, conn.cacheDir));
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
      await api.shutdown();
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
 * The local cache dir holds a *plaintext* copy of the budget while this runs, so
 * it is wiped afterward to minimize at-rest exposure on shared hosts. Because
 * `@actual-app/api` is a process singleton, calls are serialized via `inFlight`.
 */
export async function withActual<T>(
  conn: ActualConnection,
  fn: (api: ActualApi) => Promise<T>,
  api: ActualApi = actual,
): Promise<T> {
  if (inFlight) {
    throw new Error(
      "Actual client busy — another sync is in progress. Try again in a moment.",
    );
  }
  inFlight = true;

  fs.mkdirSync(conn.cacheDir, { recursive: true });

  try {
    await api.init(buildInitOptions(conn, conn.cacheDir));

    if (conn.encryptionPassword && conn.encryptionPassword.length > 0) {
      await api.downloadBudget(conn.budgetId, { password: conn.encryptionPassword });
    } else {
      await api.downloadBudget(conn.budgetId);
    }

    const result = await fn(api);

    await api.sync();
    return result;
  } finally {
    try {
      await api.shutdown();
    } catch {
      // shutdown errors are non-fatal; we're tearing down anyway
    }
    // Wipe the plaintext budget cache so it does not persist between syncs.
    try {
      fs.rmSync(conn.cacheDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    inFlight = false;
  }
}

// The Profiles page and the profile form. Listing fetches each profile's Actual
// accounts (for the mapping selects); a budget it can't reach is flagged, not fatal.

import { z } from "zod";

import { connectionForProfile } from "../actual/client.js";
import { resolveApiKey, sameActualServerUrl } from "../actual/serverUrl.js";
import { invalidateAccountsCache, listAccountsForProfile } from "../actual/accounts.js";
import { config } from "../config.js";
import { encrypt } from "../crypto/tokens.js";
import { plaidAccounts, plaidItems, profileAccountMappings, profiles } from "../db/queries.js";
import { coverage, type Coverage } from "../insights/coverage.js";
import { assertSafeServerUrl } from "../profiles/hostname.js";
import { fail, type Result } from "./result.js";
import { accountsForItem, toAccountView, type AccountView } from "./shared.js";

export type ProfileAccountView = AccountView & {
  mappedActualId: string | null;
  pendingVisible: boolean;
};

export type ProfileConnectionView = {
  itemId: string;
  institutionName: string | null;
  accounts: ProfileAccountView[];
};

export type ProfileView = {
  id: number;
  name: string;
  serverUrl: string;
  budgetId: string;
  actualError: boolean;
  actualAccounts: { id: string; name: string }[];
  connections: ProfileConnectionView[];
  coverage: Coverage;
};

export type ProfilesView = { profiles: ProfileView[] };

export async function profilesFor(
  userId: number,
  warn: (obj: object, msg: string) => void,
): Promise<ProfilesView> {
  const items = plaidItems.listByOwner(userId);
  const accounts = plaidAccounts.listByOwnerAll(userId);

  const views: ProfileView[] = [];
  for (const p of profiles.listByOwner(userId)) {
    const mappings = new Map(profileAccountMappings.listByProfile(p.id).map((m) => [m.plaid_account_id, m]));
    let actualAccounts: { id: string; name: string }[] = [];
    let actualError = false;
    if (accounts.length > 0) {
      try {
        actualAccounts = await listAccountsForProfile(p.id, connectionForProfile(p));
      } catch {
        // Sanitized: Actual may throw a message containing credentials, so we
        // never log the raw error (it could leak the plaintext secret).
        warn({ profileId: p.id }, "actual_accounts_fetch_failed_profiles");
        actualError = true;
      }
    }
    views.push({
      id: p.id,
      name: p.name,
      serverUrl: p.server_url,
      budgetId: p.budget_id,
      actualError,
      actualAccounts,
      coverage: coverage(accounts, new Set(mappings.keys())),
      connections: items
        .map((item) => ({
          itemId: item.id,
          institutionName: item.institution_name,
          accounts: accountsForItem(accounts, item).map((a) => {
            const m = mappings.get(a.plaid_account_id);
            return { ...toAccountView(a), mappedActualId: m?.actual_account_id ?? null, pendingVisible: Boolean(m?.pending_visible) };
          }),
        }))
        .filter((c) => c.accounts.length > 0),
    });
  }
  return { profiles: views };
}

export type ProfileFormView = {
  /** Null for a new profile. Secrets are never included. */
  profile: { id: number; name: string; serverUrl: string; budgetId: string; authMethod: "password" | "apikey" } | null;
  /** New-profile defaults from the environment; the passwords/key itself is never sent. */
  defaults: { serverUrl: string; hasServerPassword: boolean; hasServerApiKey: boolean };
};

/** Undefined when `id` names a profile the user doesn't own. */
export function profileFormFor(userId: number, id: number | null): ProfileFormView | undefined {
  const defaults = {
    serverUrl: config.ACTUAL_SERVER_URL ?? "",
    hasServerPassword: Boolean(config.ACTUAL_SERVER_PASSWORD),
    hasServerApiKey: Boolean(config.ACTUAL_SERVER_API_KEY?.trim()),
  };
  if (id === null) return { profile: null, defaults };
  const p = profiles.getOwned(id, userId);
  if (!p) return undefined;
  return { profile: { id: p.id, name: p.name, serverUrl: p.server_url, budgetId: p.budget_id, authMethod: p.auth_method }, defaults };
}

// ── writes ──────────────────────────────────────────────────────────

const profileInput = z.object({
  name: z.string().trim().min(1),
  serverUrl: z.string().trim().min(1),
  budgetId: z.string().trim().min(1),
  // Omitted means "password" on create, "keep stored" on update.
  authMethod: z.enum(["password", "apikey"]).optional(),
  serverPassword: z.string().optional().default(""),
  serverApiKey: z.string().optional().default(""),
  encryptionPassword: z.string().optional().default(""),
});

type ServerUrlValidator = (raw: string) => Promise<void>;

async function checkedInput(
  userId: number,
  body: unknown,
  id: number | null,
  validate: ServerUrlValidator = (raw) =>
    assertSafeServerUrl(raw, { blockPrivate: config.blockPrivateActualHosts }).then(() => undefined),
): Promise<Result<{ input: z.infer<typeof profileInput> }>> {
  const parsed = profileInput.safeParse(body);
  if (!parsed.success) return fail(400, "profile.errRequired");
  const d = parsed.data;
  try {
    await validate(d.serverUrl);
  } catch {
    return fail(400, "profile.errServerUrl");
  }
  const dup = profiles.findByOwnerServerBudget(userId, d.serverUrl, d.budgetId);
  if (dup && dup.id !== id) return fail(409, "profile.errDuplicate");
  return { ok: true, input: d };
}

/** A blank server password falls back to the configured default (never echoed). */
export async function createProfile(
  userId: number,
  body: unknown,
  validate?: ServerUrlValidator,
): Promise<Result<{ id: number }>> {
  const checked = await checkedInput(userId, body, null, validate);
  if (!checked.ok) return checked;
  const d = checked.input;
  const method = d.authMethod ?? "password";
  const serverPassword = d.serverPassword;
  const serverApiKey = d.serverApiKey;
  let credential: string;
  if (method === "apikey") {
    // A password typed while in API-key mode is a mismatch, not a fallback.
    if (serverPassword.length > 0) return fail(400, "profile.errAuthMethodChange");
    // Only a default API key for the configured server is usable as a fallback;
    // an explicit key may target any validated URL.
    const resolved = resolveApiKey({
      requestKey: serverApiKey,
      serverUrl: d.serverUrl,
      envKey: config.ACTUAL_SERVER_API_KEY ?? "",
      envUrl: config.ACTUAL_SERVER_URL ?? "",
      wrongMode: false,
    });
    if (!resolved.ok) return fail(400, "profile.errServerApiKey");
    credential = resolved.key;
  } else {
    // An API key typed while in password mode is a mismatch, not a fallback.
    // API keys are trimmed, so a whitespace-only key counts as blank.
    if (serverApiKey.trim().length > 0) return fail(400, "profile.errAuthMethodChange");
    credential = serverPassword.length > 0 ? serverPassword : (config.ACTUAL_SERVER_PASSWORD ?? "");
    if (credential.length === 0) return fail(400, "profile.errServerPw");
  }
  const id = profiles.create({
    ownerUserId: userId,
    name: d.name,
    serverUrl: d.serverUrl,
    budgetId: d.budgetId,
    serverPasswordEnc: encrypt(credential),
    encryptionPasswordEnc: d.encryptionPassword.length > 0 ? encrypt(d.encryptionPassword) : null,
    authMethod: method,
  });
  return { ok: true, id };
}

/** Blank secret fields keep the stored values; switches and endpoint moves demand a fresh credential. */
export async function updateProfile(
  userId: number,
  id: number,
  body: unknown,
  validate?: ServerUrlValidator,
): Promise<Result<{ id: number }>> {
  // Fast 404 for a profile we don't own (preserves 404-before-409 for a dup id).
  if (!profiles.getOwned(id, userId)) return fail(404, "not_found");
  const checked = await checkedInput(userId, body, id, validate);
  if (!checked.ok) return checked;
  const d = checked.input;
  // Re-read AFTER the awaited validation: a concurrent update may have changed
  // the row while we were awaiting, so derive the current method and endpoint
  // from the re-read row, never from the pre-await snapshot.
  const existing = profiles.getOwned(id, userId);
  if (!existing) return fail(404, "not_found");
  const method = d.authMethod ?? existing.auth_method;
  const switching = method !== existing.auth_method;
  const serverPassword = d.serverPassword;
  const serverApiKey = d.serverApiKey;
  const endpointChanged = !sameActualServerUrl(d.serverUrl, existing.server_url);

  // Reject a nonblank credential that belongs to the other mode (never switch
  // silently, never overwrite a stored key with a stray password).
  if (method === "apikey" && serverPassword.length > 0) return fail(400, "profile.errAuthMethodChange");
  if (method === "password" && serverApiKey.trim().length > 0) return fail(400, "profile.errAuthMethodChange");

  let newCredential: string | undefined; // undefined = keep the stored encrypted blob
  if (switching) {
    // Switching always requires a fresh matching credential; never reuse the old
    // encrypted secret, never fall back to an environment default. API keys are
    // trimmed, so whitespace-only counts as blank and still fails.
    const value = method === "apikey" ? serverApiKey.trim() : serverPassword;
    if (value.length === 0) return fail(400, "profile.errAuthMethodChange");
    newCredential = value;
  } else if (method === "apikey") {
    if (endpointChanged) {
      // The stored key was issued for the old endpoint; never send it to a
      // changed one. A fresh explicit key is required even in the same mode.
      if (serverApiKey.trim().length === 0) return fail(400, "profile.errServerApiKey");
      newCredential = serverApiKey.trim();
    } else {
      // Same mode, same endpoint: a blank/whitespace key keeps the ciphertext.
      newCredential = serverApiKey.trim().length > 0 ? serverApiKey.trim() : undefined;
    }
  } else {
    // Password mode. Blank keeps the stored value (legacy behaviour; passwords
    // are not trimmed, so whitespace-only is treated as provided).
    newCredential = serverPassword.length > 0 ? serverPassword : undefined;
  }

  profiles.update(id, {
    name: d.name,
    serverUrl: d.serverUrl,
    budgetId: d.budgetId,
    authMethod: method,
    serverPasswordEnc: newCredential !== undefined ? encrypt(newCredential) : undefined,
    encryptionPasswordEnc: d.encryptionPassword.length > 0 ? encrypt(d.encryptionPassword) : undefined,
  });
  invalidateAccountsCache(id);
  return { ok: true, id };
}

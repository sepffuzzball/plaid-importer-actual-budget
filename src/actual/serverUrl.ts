// Pure helpers for comparing Actual server endpoints and resolving an API-key
// credential. Kept free of I/O so they can be unit-tested and reused by both
// profile creation and the budget-discovery route without pulling in config.

/**
 * Canonicalize an Actual server URL for comparison: only the origin
 * (scheme + host + port) and the path, with trailing slashes stripped.
 * Query strings, fragments, and a raw-prefix match are deliberately ignored,
 * so `https://x.example` never compares equal to `https://x.example.evil`.
 * Unparseable input compares as-is (trailing slashes stripped).
 */
export function canonicalServerUrl(raw: string): string {
  const trimmed = raw.trim();
  try {
    const u = new URL(trimmed);
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

export function sameActualServerUrl(a: string, b: string): boolean {
  return canonicalServerUrl(a) === canonicalServerUrl(b);
}

export type ApiKeyResolution = { ok: true; key: string } | { ok: false; reason: "key_required" | "wrong_mode" };

/**
 * Resolve the credential for API-key mode. API keys are trimmed, so a
 * whitespace-only key counts as blank. An explicit (nonblank) caller key may
 * target any validated URL. Otherwise the configured `envKey` is used ONLY when
 * it is nonblank AND the requested server matches `envUrl`; a request key is
 * never silently replaced by an env key for a different server.
 */
export function resolveApiKey(opts: {
  requestKey: string;
  serverUrl: string;
  envKey: string;
  envUrl: string;
  wrongMode: boolean;
}): ApiKeyResolution {
  if (opts.wrongMode) return { ok: false, reason: "wrong_mode" };
  const requestKey = opts.requestKey.trim();
  if (requestKey.length > 0) return { ok: true, key: requestKey };
  const envKey = (opts.envKey ?? "").trim();
  if (envKey.length > 0 && sameActualServerUrl(opts.serverUrl, opts.envUrl)) {
    return { ok: true, key: envKey };
  }
  return { ok: false, reason: "key_required" };
}

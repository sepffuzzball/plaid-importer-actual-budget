// Create or edit a profile: which Actual server and budget it points at, and
// whether it signs in with the server password or an API key. The budget list
// loads from the server details; the Sync ID can also be typed (and is the
// default in API-key mode, where discovery is optional).
// Secrets are never sent back to the page: a blank credential keeps (or, on a
// new profile, falls back to) the stored one. Switching the method needs a
// fresh credential of the new kind.

import { useEffect, useRef, useState, type FormEvent } from "react";
import { FiCheck, FiDownload } from "react-icons/fi";
import { api, ApiError, serverAuth, type AuthMethod, type ProfileFormView, type ProfileInput } from "../api";
import { Notice, PageIntro } from "../components/layout";
import { errorText } from "../errors";
import { useI18n } from "../i18n";
import { navigate } from "../router";
import { useData } from "../useData";

type Budget = { syncId: string; name: string };
type Defaults = ProfileFormView["defaults"];

/** Discovery errors that mean "type the credential", shown via the error catalog (never raw). */
const CREDENTIAL_CODES = new Set(["api_key_required", "password_required"]);

const AUTH_METHODS: { value: AuthMethod; label: string }[] = [
  { value: "password", label: "profile.passwordAuth" },
  { value: "apikey", label: "profile.apiKeyAuth" },
];

/** New and legacy profiles sign in with the password. */
export function initialAuthMethod(profile: { authMethod?: AuthMethod | null } | null): AuthMethod {
  return profile?.authMethod === "apikey" ? "apikey" : "password";
}

/** What the profile had when the form opened (null for a new profile). */
export type StoredAuth = { authMethod: AuthMethod; serverUrl: string } | null;

/** An Actual server as the server compares them: origin + path, without trailing slashes. Unparseable input compares as typed. */
export function canonicalServerUrl(url: string): string {
  const raw = url.trim();
  try {
    const u = new URL(raw);
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

/** API keys ignore surrounding whitespace (a blank-looking key is blank); passwords are taken exactly as typed. */
export function typedCredential(method: AuthMethod, secret: string): string {
  return method === "apikey" ? secret.trim() : secret;
}

/**
 * A blank credential is fine only when something can stand in for it:
 * - editing, same method: the stored one, except an API key pointed at a different server;
 * - new profile: the configured default, which for an API key only covers the configured server.
 * A method switch always needs a fresh credential.
 */
export function credentialRequired(stored: StoredAuth, method: AuthMethod, serverUrl: string, defaults: Defaults): boolean {
  if (stored !== null) {
    if (method !== stored.authMethod) return true;
    return method === "apikey" && canonicalServerUrl(serverUrl) !== canonicalServerUrl(stored.serverUrl);
  }
  if (method === "password") return !defaults.hasServerPassword;
  return !(defaults.hasServerApiKey && defaults.serverUrl !== "" && canonicalServerUrl(serverUrl) === canonicalServerUrl(defaults.serverUrl));
}

/** The catalog key for a missing credential, mirroring the server's checks; null when the form may be sent. */
export function credentialProblem(stored: StoredAuth, method: AuthMethod, serverUrl: string, secret: string, defaults: Defaults): string | null {
  if (typedCredential(method, secret).length > 0 || !credentialRequired(stored, method, serverUrl, defaults)) return null;
  if (stored !== null && stored.authMethod !== method) return "profile.errAuthMethodChange";
  return method === "apikey" ? "profile.errServerApiKey" : "profile.errServerPw";
}

/** The save body: only the credential that matches the method, never both. */
export function profileBody(
  fields: { name: string; serverUrl: string; budgetId: string; encryptionPassword: string },
  method: AuthMethod,
  secret: string,
): ProfileInput {
  return { ...fields, ...serverAuth(method, secret) };
}

/** What a method switch resets: the typed secret and any list fetched with it. API keys are scoped to one budget, so typing its Sync ID is the main path. */
export function afterMethodSwitch(next: AuthMethod): { secret: ""; budgets: null; budgetStatus: "idle"; manual: boolean } {
  return { secret: "", budgets: null, budgetStatus: "idle", manual: next === "apikey" };
}

/** Budget discovery state, tagged with the generation of the request allowed to fill it. */
export type DiscoveryState = {
  generation: number;
  budgets: Budget[] | null;
  budgetStatus: "idle" | "loading" | "error";
  budgetError: string | null;
};

/**
 * After the server URL or credential changes: drop the list and status, and move to a new
 * generation so a request still running for the old inputs can't land. Everything else in the
 * form (the typed Sync ID, manual mode, the inputs themselves) is left as it is.
 */
export function resetDiscovery<S extends DiscoveryState>(state: S): S {
  return { ...state, generation: state.generation + 1, budgets: null, budgetStatus: "idle", budgetError: null };
}

/** Whether a discovery response started at `request` may still be applied. */
export function isCurrentRequest(request: number, state: Pick<DiscoveryState, "generation">): boolean {
  return request === state.generation;
}

export function ProfileForm({ id }: { id: string | null }) {
  const { t } = useI18n();
  const form = useData(() => api.profileForm(id), [id]);
  const editing = form.data?.profile ?? null;
  const stored: StoredAuth = editing ? { authMethod: initialAuthMethod(editing), serverUrl: editing.serverUrl } : null;

  const [name, setName] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [authMethod, setAuthMethod] = useState<AuthMethod>("password");
  // One field for whichever credential the method needs; cleared on every switch.
  const [secret, setSecret] = useState("");
  const [budgetId, setBudgetId] = useState("");
  const [encryptionPassword, setEncryptionPassword] = useState("");
  const [budgets, setBudgets] = useState<Budget[] | null>(null);
  const [manual, setManual] = useState(false);
  const [budgetStatus, setBudgetStatus] = useState<"idle" | "loading" | "error">("idle");
  // A missing-credential code from discovery gets its own message; anything else stays generic.
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // The discovery generation. Bumped by every load, URL or credential edit, and method
  // switch, so a budget list still loading for older inputs is dropped.
  const budgetRequest = useRef(0);

  // Fill the fields once the form data arrives.
  useEffect(() => {
    if (!form.data) return;
    const p = form.data.profile;
    const method = initialAuthMethod(p);
    setName(p?.name ?? "");
    setServerUrl(p?.serverUrl ?? form.data.defaults.serverUrl);
    setBudgetId(p?.budgetId ?? "");
    setAuthMethod(method);
    setManual(method === "apikey");
    // A new profile on the configured server can list budgets right away.
    if (!p && form.data.defaults.serverUrl && form.data.defaults.hasServerPassword) void loadBudgets(form.data.defaults.serverUrl, "password", "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.data]);

  async function loadBudgets(url = serverUrl, method = authMethod, typed = secret) {
    if (!url) return;
    const request = ++budgetRequest.current;
    setBudgetStatus("loading");
    setBudgetError(null);
    try {
      const list = (await api.budgets(url, serverAuth(method, typed))).budgets;
      if (!isCurrentRequest(request, { generation: budgetRequest.current })) return;
      setBudgets(list);
      setBudgetStatus("idle");
    } catch (err) {
      if (!isCurrentRequest(request, { generation: budgetRequest.current })) return;
      setBudgetError(err instanceof ApiError && CREDENTIAL_CODES.has(err.code) ? err.code : null);
      setBudgetStatus("error");
    }
  }

  // Runs synchronously in the input handlers (not in an effect), so an in-flight request is
  // invalidated before the new value is even rendered.
  function clearDiscovery() {
    const next = resetDiscovery({ generation: budgetRequest.current, budgets, budgetStatus, budgetError });
    budgetRequest.current = next.generation;
    setBudgets(next.budgets);
    setBudgetStatus(next.budgetStatus);
    setBudgetError(next.budgetError);
  }

  function changeServerUrl(value: string) {
    clearDiscovery();
    setServerUrl(value);
  }

  function changeSecret(value: string) {
    clearDiscovery();
    setSecret(value);
  }

  function changeMethod(next: AuthMethod) {
    if (next === authMethod) return;
    // Never carry a typed secret or a list fetched with it across methods.
    clearDiscovery();
    const reset = afterMethodSwitch(next);
    setAuthMethod(next);
    setSecret(reset.secret);
    setManual(reset.manual);
    setProblem(null);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!form.data) return;
    const missing = credentialProblem(stored, authMethod, serverUrl, secret, form.data.defaults);
    if (missing) {
      setProblem(t(missing));
      return;
    }
    setSaving(true);
    setProblem(null);
    const body = profileBody({ name, serverUrl, budgetId, encryptionPassword }, authMethod, secret);
    try {
      if (editing) await api.updateProfile(editing.id, body);
      else await api.createProfile(body);
      navigate("/profiles");
    } catch (err) {
      setProblem(errorText(t, err instanceof ApiError ? err.code : "network"));
      setSaving(false);
    }
  }

  const title = id === null ? t("profile.newTitle") : t("profile.editTitle");
  if (form.error) return <Notice tone="error">{errorText(t, form.error)}</Notice>;
  if (!form.data) return null;

  const { defaults } = form.data;
  const apiKey = authMethod === "apikey";
  // Whether a blank field is accepted: it keeps the stored credential (editing) or uses the configured one (new).
  const blankOk = !credentialRequired(stored, authMethod, serverUrl, defaults);

  // The stored budget stays selectable before the list loads (and if it's missing from it).
  const options: Budget[] = budgets ?? [];
  const showCurrent = budgetId && !options.some((b) => b.syncId === budgetId);

  return (
    <>
      <PageIntro eyebrow={t("profiles.eyebrow")} title={title} description={t("profiles.formLede")} />
      <section className="panel form-panel">
        {problem && <Notice tone="error">{problem}</Notice>}
        <form onSubmit={submit}>
          <label>
            {t("profile.name")}
            <input value={name} onChange={(e) => setName(e.target.value)} required autoFocus />
          </label>

          <fieldset>
            <legend>{t("profile.serverDetails")}</legend>
            <label>
              {t("profile.serverUrl")}
              <input type="url" value={serverUrl} onChange={(e) => changeServerUrl(e.target.value)} placeholder="https://budget.example.com" required spellCheck={false} />
            </label>
          </fieldset>

          <fieldset>
            <legend>{t("profile.authMethod")}</legend>
            <div className="segmented" role="radiogroup" aria-label={t("profile.authMethod")}>
              {AUTH_METHODS.map((m) => (
                <label key={m.value}>
                  <input type="radio" name="authMethod" value={m.value} checked={authMethod === m.value} onChange={() => changeMethod(m.value)} />
                  <span>{t(m.label)}</span>
                </label>
              ))}
            </div>
            <label>
              {apiKey ? t("profile.apiKey") : t("profile.serverPassword")}
              <input
                // A fresh input per method, so the browser can't refill the other kind of secret.
                key={authMethod}
                type="password"
                value={secret}
                onChange={(e) => changeSecret(e.target.value)}
                onBlur={() => !editing && !apiKey && serverUrl && secret && void loadBudgets()}
                autoComplete="off"
                spellCheck={false}
                required={!blankOk}
              />
              {apiKey && <span className="field-hint">{t("profile.apiKeyHelp")}</span>}
              {blankOk &&
                (editing ? (
                  <span className="field-hint">{t("profile.keepBlank")}</span>
                ) : (
                  <span className="field-hint">{apiKey ? t("profile.apiKeyDefault") : t("profile.serverPwDefault")}</span>
                ))}
            </label>
          </fieldset>

          <label>
            {t("profile.budgetId")}
            {manual ? (
              <input value={budgetId} onChange={(e) => setBudgetId(e.target.value)} required spellCheck={false} className="mono" />
            ) : (
              <span className="input-row">
                <select value={budgetId} onChange={(e) => setBudgetId(e.target.value)} required>
                  <option value="">{budgets ? t("profile.chooseBudget") : t("profile.loadBudgetsFirst")}</option>
                  {showCurrent && <option value={budgetId}>{budgetId}</option>}
                  {options.map((b) => (
                    <option key={b.syncId} value={b.syncId}>
                      {b.name}
                    </option>
                  ))}
                </select>
                <button type="button" className="secondary" onClick={() => void loadBudgets()} disabled={!serverUrl || budgetStatus === "loading"}>
                  <FiDownload aria-hidden="true" />
                  {t("profile.loadBudgets")}
                </button>
              </span>
            )}
            <span className="field-hint">
              {manual && t("profile.manualSyncIdHelp")}
              {!manual && budgetStatus === "loading" && t("profile.budgetsLoading")}
              {!manual && budgetStatus === "error" && (budgetError ? errorText(t, budgetError) : t("profile.budgetsError"))}{" "}
              <button type="button" className="text-button" onClick={() => setManual(!manual)}>
                {manual ? t("profiles.pickFromList") : t("profile.enterManually")}
              </button>
            </span>
          </label>

          <label>
            {t("profile.encPassword")}
            <input type="password" value={encryptionPassword} onChange={(e) => setEncryptionPassword(e.target.value)} autoComplete="off" />
            <span className="field-hint">{editing ? t("profile.encHelpEdit") : t("profile.encHelp")}</span>
          </label>

          <div className="form-actions">
            <button type="submit" className="primary" disabled={saving}>
              <FiCheck aria-hidden="true" />
              {editing ? t("common.save") : t("profile.create")}
            </button>
            <a className="secondary" href="/profiles">
              {t("common.cancel")}
            </a>
          </div>
        </form>
      </section>
    </>
  );
}

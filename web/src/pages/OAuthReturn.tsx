// Where a bank's OAuth flow sends the browser back: re-open the same Link
// session with the stored token, finish it as the flow it was started as (new,
// relink, account selection or product consent), then go to Connections.
// Without the stored flow nothing is guessed: the viewer starts again.

import { useEffect, useRef, useState } from "react";
import { ApiError } from "../api";
import { Notice, PageIntro } from "../components/layout";
import { errorText } from "../errors";
import { useI18n } from "../i18n";
import { clearFlow, completeFlow, openLink, readFlow } from "../plaid";
import { navigate } from "../router";

export function OAuthReturn() {
  const { t } = useI18n();
  const [problem, setProblem] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    // Strict mode runs effects twice in dev; Link must open once.
    if (started.current) return;
    started.current = true;
    let store: Storage | null = null;
    try {
      store = sessionStorage;
    } catch {}
    const stored = readFlow(store);
    if (!stored.ok) {
      clearFlow(store);
      setProblem(t(stored.reason === "expired" ? "oauth.expired" : "oauth.missingFlow"));
      return;
    }
    const { token, ctx } = stored;
    openLink(token, ctx, { receivedRedirectUri: location.href })
      .then(async (publicToken) => {
        if (publicToken !== null) await completeFlow(ctx, publicToken, store);
        navigate("/connections", { replace: true });
      })
      .catch((e: unknown) => {
        clearFlow(store);
        setProblem(e instanceof ApiError ? errorText(t, e.code) : t("home.plaidExited", { msg: (e as Error).message }));
      });
  }, [t]);

  return (
    <>
      <PageIntro eyebrow={t("connections.eyebrow")} title={t("oauth.title")} description={t("oauth.description")} />
      {problem && (
        <Notice tone="error">
          <span>{problem}</span>
          <a href="/connections">{t("oauth.back")}</a>
        </Notice>
      )}
    </>
  );
}

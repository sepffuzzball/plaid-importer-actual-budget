// Banks linked through Plaid: health at a glance, accounts with the budgets they
// feed, and the actions that talk to Plaid (link, relink, manage, sync, remove).
// After an action the page re-reads its data instead of reloading. Each bank
// also has an expandable Products section (local toggles and manual, paid
// product reads); every Link flow is finished through its server-side flow.

import { useState, type ReactNode } from "react";
import { FiEdit2, FiLink, FiPlus, FiRefreshCw } from "react-icons/fi";
import { api, ApiError, isCleanupOnly, remainingReports, type ConnectionView, type LinkTokenRequest, type SyncResult, type SyncSkip } from "../api";
import { EmptyState, Notice, PageIntro, Panel, type Tone } from "../components/layout";
import { FreshnessChip, Meter, RelTime, Chip } from "../components/marks";
import { isLegacyOnly, legacyFlags, linkTokenBody, LinkOptions, normalizeFlags, planLink, ProductControls } from "../components/ProductControls";
import { ConfirmButton, IconButton, Row } from "../components/Row";
import { errorText } from "../errors";
import { useI18n } from "../i18n";
import { runLinkFlow } from "../plaid";
import { useShell } from "../shell";
import { useData } from "../useData";

type Message = { tone: Tone; text: string };

/**
 * How a skipped connection reads after a manual sync. A connection with
 * Transactions turned off is not throttled, and neither is shown as synced.
 * Older servers send no reason: that was always the sync limit.
 */
export function skipMessage(s: SyncSkip): { tone: Tone; key: string; vars: Record<string, number> } {
  const minutes = typeof s.retryAfterMinutes === "number" && s.retryAfterMinutes > 0 ? s.retryAfterMinutes : null;
  switch (s.reason) {
    case "product_disabled":
      return { tone: "info", key: "sync.skip.productDisabled", vars: {} };
    case "busy":
      return { tone: "warn", key: "sync.skip.busy", vars: {} };
    case "unconfirmed_action":
      return { tone: "warn", key: "sync.skip.unconfirmed", vars: {} };
    default:
      return minutes !== null ? { tone: "warn", key: "home.connSkipped", vars: { minutes } } : { tone: "warn", key: "sync.skip.rateLimited", vars: {} };
  }
}

/** Per-bank notes for a sync: skipped banks get their reason only, never an "imported 0". */
export function syncNotes(r: Pick<SyncResult, "synced" | "skipped">): Record<string, { tone: Tone; key: string; vars: Record<string, number> }[]> {
  const notes: Record<string, { tone: Tone; key: string; vars: Record<string, number> }[]> = {};
  const skipped = new Set(r.skipped.map((s) => s.itemId));
  for (const s of r.synced) if (!skipped.has(s.itemId)) notes[s.itemId] = [{ tone: "ok", key: "home.connImported", vars: { count: s.imported } }];
  for (const s of r.skipped) (notes[s.itemId] ??= []).push(skipMessage(s));
  return notes;
}

/** The warning after a disconnect that left asset reports at Plaid, or null. */
export function removalWarning(res: unknown): { count: number } | null {
  const count = remainingReports(res).length;
  return count > 0 ? { count } : null;
}

export function Connections() {
  const { t, num, dateTime } = useI18n();
  const { refreshBanners } = useShell();
  const { data, error, reload } = useData(api.connections);
  // Product availability is a local read; without it, linking falls back to Transactions only.
  const products = useData(api.productsConfig);
  const productConfig = products.data;
  const [linkOptions, setLinkOptions] = useState(false);
  /** Bumped when a connection itself changes, so older product answers are dropped. */
  const [linkVersion, setLinkVersion] = useState(0);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [page, setPage] = useState<Message | null>(null);
  const [perBank, setPerBank] = useState<Record<string, Message[]>>({});

  const all = data?.items ?? [];
  // Removed banks are listed only while they hold retained reports: cleanup is all they offer.
  const items = all.filter((i) => !isCleanupOnly(i));
  const cleanup = all.filter((i) => isCleanupOnly(i));
  const syncable = items.flatMap((i) => i.accounts.filter((a) => a.accessStatus !== "deselected").map((a) => a.plaidAccountId));
  const allPicked = syncable.length > 0 && syncable.every((id) => picked.has(id));
  const setMany = (ids: string[], on: boolean) =>
    setPicked((p) => {
      const next = new Set(p);
      ids.forEach((id) => (on ? next.add(id) : next.delete(id)));
      return next;
    });

  const fail = (e: unknown) => setPage({ tone: "error", text: e instanceof ApiError ? errorText(t, e.code) : t("home.plaidExited", { msg: (e as Error).message }) });

  /** Runs an action with one busy marker, then re-reads the page and banners. */
  async function act(key: string, run: () => Promise<void>) {
    setBusy(key);
    setPage(null);
    try {
      await run();
      await reload();
      refreshBanners();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  }

  const showSync = (r: SyncResult) => {
    const msgs: Record<string, Message[]> = {};
    for (const [itemId, notes] of Object.entries(syncNotes(r)))
      msgs[itemId] = notes.map((n) => ({ tone: n.tone, text: t(n.key, n.key === "home.connImported" ? { count: num(n.vars.count ?? 0) } : n.vars) }));
    setPerBank(msgs);
    setPage(r.status === "success" ? { tone: "ok", text: t("connections.syncDone", { count: num(r.totalImported) }) } : { tone: "error", text: t("connections.syncFailed", { count: num(r.totalImported) }) });
  };

  const sync = (selected: boolean) => {
    if (selected && picked.size === 0) {
      setPage({ tone: "warn", text: t("home.pickAccount") });
      return;
    }
    void act("sync", async () => {
      setPerBank({});
      showSync(await api.sync(selected ? { scope: "selected", plaidAccountIds: [...picked] } : { scope: "all" }));
    });
  };

  /** Opens Link for a new connection; the server finishes it as the flow it issued. */
  const startLink = (body: LinkTokenRequest) =>
    act("link", async () => {
      if (await runLinkFlow(await api.linkToken(body))) setLinkOptions(false);
      setLinkVersion((v) => v + 1);
    });
  /** Only Transactions available (or no product settings): the one-click link, as before. */
  const link = () => {
    if (!productConfig || isLegacyOnly(normalizeFlags(productConfig.globalEnabled))) {
      void startLink(linkTokenBody(planLink("transactions", [], legacyFlags()), { costAcknowledged: false }));
      return;
    }
    setPage(null);
    setLinkOptions(true);
  };
  // Relink and account selection: the stored flow tells the server what to do on completion.
  const relink = (item: ConnectionView) =>
    act(`relink:${item.id}`, async () => {
      await runLinkFlow(await api.updateToken(item.id), { itemId: item.id });
      setLinkVersion((v) => v + 1);
    });
  const manage = (item: ConnectionView) =>
    act(`manage:${item.id}`, async () => {
      await runLinkFlow(await api.accountSelectToken(item.id), { itemId: item.id });
      setLinkVersion((v) => v + 1);
    });
  const remove = (item: ConnectionView, name: string) =>
    act(`remove:${item.id}`, async () => {
      const res = await api.removeItem(item.id);
      setLinkVersion((v) => v + 1);
      const warning = removalWarning(res);
      if (warning) setPage({ tone: "warn", text: t("products.remove.reportsLeft", { count: num(warning.count), institution: name }) });
    });

  const linkButton = (primary: boolean): ReactNode =>
    primary ? (
      <button type="button" className="primary" onClick={() => link()} disabled={busy !== null}>
        <FiLink aria-hidden="true" />
        {t("home.linkAccount")}
      </button>
    ) : (
      <IconButton label={t("home.linkAnother")} onClick={() => link()} disabled={busy !== null}>
        <FiPlus aria-hidden="true" />
      </IconButton>
    );

  return (
    <>
      <PageIntro
        eyebrow={t("connections.eyebrow")}
        title={t("home.connections")}
        description={t("home.connectionsDesc")}
        actions={
          items.length > 0 && (
            <>
              <button type="button" className="primary" onClick={() => sync(true)} disabled={busy !== null}>
                <FiRefreshCw aria-hidden="true" className={busy === "sync" ? "spin" : ""} />
                {t("home.syncSelected")}
              </button>
              <button type="button" className="secondary" onClick={() => sync(false)} disabled={busy !== null}>
                <FiRefreshCw aria-hidden="true" />
                {t("home.syncAll")}
              </button>
              {linkButton(false)}
            </>
          )
        }
      />
      {error && <Notice tone="error">{errorText(t, error)}</Notice>}
      {page && (
        <Notice tone={page.tone} onDismiss={() => setPage(null)} dismissLabel={t("shell.dismiss")}>
          {page.text}
        </Notice>
      )}
      {busy === "sync" && <Notice>{t("home.syncing")}</Notice>}
      {linkOptions && productConfig && (
        <LinkOptions config={productConfig} disabled={busy !== null} onStart={(body) => void startLink(body)} onCancel={() => setLinkOptions(false)} />
      )}

      {productConfig && cleanup.length > 0 && (
        <div className="stack">
          {cleanup.map((item) => {
            const name = item.institutionName ?? t("health.unknownBank");
            return (
              <Panel key={item.id} title={name} description={t("products.cleanup.help")} meta={<Chip tone="warn">{t("products.cleanup.removed")}</Chip>}>
                <ProductControls
                  itemId={item.id}
                  itemName={name}
                  cleanupOnly
                  onCleared={() => void reload()}
                  config={productConfig}
                  version={linkVersion}
                  disabled={busy !== null}
                />
              </Panel>
            );
          })}
        </div>
      )}

      {data && items.length === 0 && (
        <EmptyState title={t("home.noBanks")} description={t("connections.emptyHelp")}>
          {linkButton(true)}
        </EmptyState>
      )}

      {items.length > 0 && (
        <div className="stack">
          <label className="check">
            <input type="checkbox" checked={allPicked} onChange={() => setMany(syncable, !allPicked)} /> {t("home.selectAll")}
          </label>
          {items.map((item) => {
            const ids = item.accounts.filter((a) => a.accessStatus !== "deselected").map((a) => a.plaidAccountId);
            const bankPicked = ids.length > 0 && ids.every((id) => picked.has(id));
            const name = item.institutionName ?? t("health.unknownBank");
            return (
              <Panel
                key={item.id}
                className="panel-hover"
                title={name}
                meta={
                  <>
                    <FreshnessChip kind={item.freshness} />
                    <span>
                      {item.lastSyncedAt ? (
                        <>
                          {t("dashboard.lastSync")} <RelTime at={item.lastSyncedAt} />
                        </>
                      ) : (
                        t("home.neverSynced")
                      )}
                    </span>
                  </>
                }
                actions={
                  <>
                    {item.status === "requires_relink" && (
                      <button type="button" className="secondary" onClick={() => void relink(item)} disabled={busy !== null}>
                        <FiLink aria-hidden="true" />
                        {t("home.relink")}
                      </button>
                    )}
                    <span className="row-actions">
                      {item.status !== "requires_relink" && (
                        <IconButton label={`${t("home.manageAccounts")}: ${name}`} onClick={() => void manage(item)} disabled={busy !== null}>
                          <FiEdit2 aria-hidden="true" />
                        </IconButton>
                      )}
                      <ConfirmButton
                        label={`${t("home.remove")}: ${name}`}
                        question={t("home.removeConfirm", { institution: name })}
                        disabled={busy !== null}
                        onConfirm={() => void remove(item, name)}
                      />
                    </span>
                  </>
                }
              >
                {item.rateLimit && (
                  <div className="panel-meter">
                    <Meter
                      value={item.rateLimit.used}
                      max={item.rateLimit.max}
                      full={item.rateLimit.full}
                      label={t("connections.rateLimit", { used: num(item.rateLimit.used), max: num(item.rateLimit.max), hours: num(item.rateLimit.windowHours) })}
                      detail={item.rateLimit.full && item.rateLimit.freesAt ? t("connections.rateLimitFull", { when: dateTime(item.rateLimit.freesAt) }) : undefined}
                    />
                  </div>
                )}
                {ids.length > 0 && (
                  <label className="check small bank-select">
                    <input type="checkbox" checked={bankPicked} onChange={() => setMany(ids, !bankPicked)} /> {t("connections.selectBank")}
                  </label>
                )}
                <ul className="row-list">
                  {item.accounts.map((a) => {
                    const off = a.accessStatus === "deselected";
                    return (
                      <Row
                        key={a.plaidAccountId}
                        muted={off}
                        lead={<input type="checkbox" aria-label={a.name} checked={picked.has(a.plaidAccountId)} disabled={off} onChange={() => setMany([a.plaidAccountId], !picked.has(a.plaidAccountId))} />}
                        title={
                          <>
                            {a.name}
                            {a.mask && <span className="muted mono small">····{a.mask}</span>}
                            {off && <Chip tone="warn">{t("home.notSyncing")}</Chip>}
                          </>
                        }
                        secondary={
                          <>
                            {a.type && `${a.type} · `}
                            {off ? t("home.notSyncingHelp") : a.budgets > 0 ? t("connections.feeds", { count: num(a.budgets) }) : t("connections.notRouted")}
                          </>
                        }
                        aside={
                          !off && (
                            <>
                              <span>{t("insights.chart.imported", { count: num(a.imported30) })}</span>
                              <small>{t("connections.last30")}</small>
                            </>
                          )
                        }
                        actions={
                          off && (
                            <ConfirmButton
                              label={`${t("home.remove")}: ${a.name}`}
                              question={t("home.accountRemoveConfirm", { name: a.name })}
                              disabled={busy !== null}
                              onConfirm={() => void act(`remove:${a.plaidAccountId}`, () => api.removeAccount(item.id, a.plaidAccountId).then(() => {}))}
                            />
                          )
                        }
                      />
                    );
                  })}
                </ul>
                {productConfig && (
                  <ProductControls
                    itemId={item.id}
                    itemName={name}
                    cleanupOnly={false}
                    config={productConfig}
                    version={linkVersion}
                    disabled={busy !== null}
                  />
                )}
                {(perBank[item.id] ?? []).map((m, i) => (
                  <Notice key={i} tone={m.tone}>
                    {m.text}
                  </Notice>
                ))}
              </Panel>
            );
          })}
        </div>
      )}
    </>
  );
}

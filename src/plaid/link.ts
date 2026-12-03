import crypto from "node:crypto";

import {
  CountryCode,
  Products,
  type AccountBase,
  type LinkTokenCreateRequest,
} from "plaid";

import { config } from "../config.js";
import { type CoreProduct } from "../products/catalog.js";
import { effectiveInitialHistoryDays } from "./history.js";
import { plaid } from "./client.js";

export type ExchangeResult = {
  itemId: string;
  accessToken: string;
  institutionId: string | null;
  institutionName: string | null;
  accounts: AccountBase[];
};

/**
 * Map a standalone catalog core product to its Plaid Link `Products` value.
 * `balance`, `recurring_transactions`, `transactions_refresh` and
 * `investments_refresh` are NEVER members of a Link `products` array, so this
 * mapping only ever produces core Link products.
 */
export function coreToProducts(product: CoreProduct): Products {
  switch (product) {
    case "transactions":
      return Products.Transactions;
    case "liabilities":
      return Products.Liabilities;
    case "investments":
      return Products.Investments;
    case "statements":
      return Products.Statements;
    case "assets":
      return Products.Assets;
  }
}

/** The plaid-level inputs a product-aware Link token builder accepts. */
export type ProductLinkTokenArgs = {
  /** Core products to request. Absent/empty means none requested. */
  products?: readonly Products[];
  /** Cores to collect consent for without billing until used. */
  additionalConsentedProducts?: readonly Products[];
  /** Present for update-mode flows (reauth / consent / account selection). */
  accessToken?: string;
  /** Enable the account-selection update flow. */
  accountSelectionEnabled?: boolean;
  /** Statement date range, only when the primary product is `statements`. */
  statements?: { startDate: string; endDate: string };
};

/**
 * Product-aware `/link/token/create` builder. All common fields (user,
 * client_name, country codes, language, redirect_uri) come from config. A
 * history window is only meaningful on the first link (no access_token); it is
 * omitted in update mode so re-auth never changes history depth.
 */
export async function createLinkTokenForProducts(
  args: ProductLinkTokenArgs,
): Promise<{ link_token: string }> {
  const req: LinkTokenCreateRequest = {
    user: { client_user_id: stableClientUserId() },
    client_name: "plaid-importer",
    country_codes: config.countryCodes.map((c) => c as CountryCode),
    language: config.PLAID_LANGUAGE,
    ...(config.redirectUri !== undefined ? { redirect_uri: config.redirectUri } : {}),
  };

  if (args.products !== undefined && args.products.length > 0) {
    req.products = [...args.products];
  }
  if (
    args.additionalConsentedProducts !== undefined &&
    args.additionalConsentedProducts.length > 0
  ) {
    req.additional_consented_products = [...args.additionalConsentedProducts];
  }
  if (args.accessToken !== undefined) {
    req.access_token = args.accessToken;
  }
  if (args.accountSelectionEnabled === true) {
    req.update = { account_selection_enabled: true };
  }
  if (args.statements !== undefined) {
    req.statements = {
      start_date: args.statements.startDate,
      end_date: args.statements.endDate,
    };
  }
  // A history window only ever asks for Transactions on the FIRST link of a
  // Transactions-primary connection. Update-mode flows and non-Transactions
  // primaries never change history depth.
  if (args.accessToken === undefined && args.products?.[0] === Products.Transactions) {
    req.transactions = { days_requested: effectiveInitialHistoryDays() };
  }

  const res = await plaid.linkTokenCreate(req);
  return { link_token: res.data.link_token };
}

export async function createLinkToken(): Promise<{ link_token: string }> {
  return createLinkTokenForProducts({ products: [Products.Transactions] });
}

export async function createAccountSelectLinkToken(accessToken: string): Promise<{ link_token: string }> {
  return createLinkTokenForProducts({
    accessToken,
    accountSelectionEnabled: true,
  });
}

export async function createUpdateLinkToken(accessToken: string): Promise<{ link_token: string }> {
  return createLinkTokenForProducts({ accessToken });
}

export async function exchangePublicToken(publicToken: string): Promise<ExchangeResult> {
  const exchange = await plaid.itemPublicTokenExchange({
    public_token: publicToken,
  });

  const accessToken = exchange.data.access_token;
  const itemId = exchange.data.item_id;

  const [itemRes, accountsRes] = await Promise.all([
    plaid.itemGet({ access_token: accessToken }),
    plaid.accountsGet({ access_token: accessToken }),
  ]);

  const institutionId = itemRes.data.item.institution_id ?? null;
  let institutionName: string | null = null;
  if (institutionId !== null) {
    try {
      const inst = await plaid.institutionsGetById({
        institution_id: institutionId,
        country_codes: config.countryCodes.map((c) => c as CountryCode),
      });
      institutionName = inst.data.institution.name;
    } catch {
      institutionName = null;
    }
  }

  return {
    itemId,
    accessToken,
    institutionId,
    institutionName,
    accounts: accountsRes.data.accounts,
  };
}

export async function fetchAccounts(accessToken: string): Promise<AccountBase[]> {
  const res = await plaid.accountsGet({ access_token: accessToken });
  return res.data.accounts;
}

export async function removeItem(
  accessToken: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  await plaid.itemRemove(
    { access_token: accessToken },
    {
      timeout: Math.max(1, Math.min(30_000, options.timeoutMs ?? 30_000)),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    },
  );
}

/**
 * Re-audit an owned item's health via the provider. Returns the item id Plaid
 * reports for the token and any `error` it surfaced (null when healthy). Never
 * throws on a provider error - callers decide whether to reactivate.
 */
export async function getItemHealth(
  accessToken: string,
): Promise<{ itemId: string; error: { code: string; message: string } | null }> {
  const res = await plaid.itemGet({ access_token: accessToken });
  const item = res.data.item;
  return {
    itemId: item.item_id,
    error:
      item.error === null || item.error === undefined
        ? null
        : { code: item.error.error_code, message: item.error.error_message },
  };
}

function stableClientUserId(): string {
  // Single-user app — derive a stable per-deployment id from the configured user
  // so Plaid sees a consistent identity across Link sessions.
  return crypto.createHash("sha256").update(config.APP_USER).digest("hex").slice(0, 32);
}

import type { RemovedTransaction, Transaction } from "plaid";

import { plaid } from "./client.js";
import { safePlaidError } from "./errors.js";

export type ItemDelta = {
  added: Transaction[];
  modified: Transaction[];
  removed: RemovedTransaction[];
  nextCursor: string;
};

export async function syncItem(args: {
  accessToken: string;
  cursor: string | null;
  beforeRequest?: () => Promise<void> | void;
}): Promise<ItemDelta> {
  const added: Transaction[] = [];
  const modified: Transaction[] = [];
  const removed: RemovedTransaction[] = [];

  // Bound the whole pull so a network hang cannot let the transactions_sync
  // lease expire forever. One deadline (90s) and one AbortSignal per pull;
  // there is no retry, so a lost lease surfaces as an `unconfirmed_action` skip.
  const deadline = Date.now() + 90_000;
  const signal = AbortSignal.timeout(90_000);

  let cursor: string | undefined = args.cursor ?? undefined;
  let hasMore = true;

  while (hasMore) {
    signal.throwIfAborted();
    if (args.beforeRequest !== undefined) {
      await args.beforeRequest();
    }
    signal.throwIfAborted();

    const res = await plaid.transactionsSync(
      {
        access_token: args.accessToken,
        ...(cursor !== undefined ? { cursor } : {}),
      },
      {
        signal,
        timeout: Math.max(1, Math.min(90_000, deadline - Date.now())),
      },
    );

    added.push(...res.data.added);
    modified.push(...res.data.modified);
    removed.push(...res.data.removed);

    cursor = res.data.next_cursor;
    hasMore = res.data.has_more;
  }

  return { added, modified, removed, nextCursor: cursor ?? "" };
}

export class PlaidItemLoginRequiredError extends Error {
  constructor() {
    super("ITEM_LOGIN_REQUIRED");
    this.name = "PlaidItemLoginRequiredError";
  }
}

export function classifyPlaidError(err: unknown): string {
  return safePlaidError(err).code ?? "unknown";
}

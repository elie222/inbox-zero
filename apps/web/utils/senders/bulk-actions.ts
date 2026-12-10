import { NewsletterStatus } from "@/generated/prisma/enums";
import type { BulkSenderActionName } from "@/utils/actions/unsubscriber.validation";
import type { EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import { getSenderUnsubscribeSource } from "@/utils/senders/source";
import {
  setSenderStatusWithAutoArchive,
  unsubscribeSenderAndMark,
} from "@/utils/senders/unsubscribe";

export type BulkSenderActionResult = {
  senderEmail: string;
  ok: boolean;
  status: NewsletterStatus | null;
  reason?: string;
};

const BULK_SENDER_ACTION_CONCURRENCY = 4;

export async function applySenderBulkActions({
  actions,
  emailAccountId,
  emailProvider,
  logger,
}: {
  actions: { senderEmail: string; action: BulkSenderActionName }[];
  emailAccountId: string;
  emailProvider: EmailProvider;
  logger: Logger;
}): Promise<BulkSenderActionResult[]> {
  if (actions.length === 0) return [];

  // Share a single filters list fetch across all status actions in the batch.
  let filtersPromise:
    | Promise<Awaited<ReturnType<EmailProvider["getFiltersList"]>> | undefined>
    | undefined;
  const getSharedFilters = () => {
    if (typeof emailProvider.getFiltersList !== "function") {
      return Promise.resolve(undefined);
    }
    if (!filtersPromise) {
      filtersPromise = emailProvider.getFiltersList().catch((error) => {
        filtersPromise = undefined;
        throw error;
      });
    }
    return filtersPromise;
  };

  // Group actions by normalized sender so distinct senders run concurrently
  // while multiple actions for the same sender run in input order.
  const senderGroups = new Map<
    string,
    Array<{
      index: number;
      action: { senderEmail: string; action: BulkSenderActionName };
    }>
  >();
  for (let i = 0; i < actions.length; i++) {
    const key = actions[i].senderEmail.trim().toLowerCase();
    const group = senderGroups.get(key);
    if (group) group.push({ index: i, action: actions[i] });
    else senderGroups.set(key, [{ index: i, action: actions[i] }]);
  }
  const groups = [...senderGroups.values()];

  const results = new Array<BulkSenderActionResult>(actions.length);
  let nextGroupIndex = 0;

  const workerCount = Math.min(BULK_SENDER_ACTION_CONCURRENCY, groups.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextGroupIndex < groups.length) {
        const group = groups[nextGroupIndex++];
        for (const item of group) {
          results[item.index] = await applySenderBulkAction({
            action: item.action,
            emailAccountId,
            emailProvider,
            logger,
            getSharedFilters,
          });
        }
      }
    }),
  );

  return results;
}

async function applySenderBulkAction({
  action,
  emailAccountId,
  emailProvider,
  logger,
  getSharedFilters,
}: {
  action: { senderEmail: string; action: BulkSenderActionName };
  emailAccountId: string;
  emailProvider: EmailProvider;
  logger: Logger;
  getSharedFilters: () => Promise<
    Awaited<ReturnType<EmailProvider["getFiltersList"]>> | undefined
  >;
}): Promise<BulkSenderActionResult> {
  try {
    switch (action.action) {
      case "unsubscribe":
        return await unsubscribeSender({
          senderEmail: action.senderEmail,
          emailAccountId,
          emailProvider,
          logger,
        });
      case "approved":
        return await setStatus({
          senderEmail: action.senderEmail,
          status: NewsletterStatus.APPROVED,
          emailAccountId,
          emailProvider,
          getSharedFilters,
        });
      case "auto_archived":
        return await setStatus({
          senderEmail: action.senderEmail,
          status: NewsletterStatus.AUTO_ARCHIVED,
          emailAccountId,
          emailProvider,
          getSharedFilters,
        });
      case "clear":
        return await setStatus({
          senderEmail: action.senderEmail,
          status: null,
          emailAccountId,
          emailProvider,
          getSharedFilters,
        });
    }
  } catch (error) {
    logger.error("Bulk sender action failed", {
      error,
      action: action.action,
    });
    logger.trace("Bulk sender action failed for sender", {
      senderEmail: action.senderEmail,
    });
    return {
      senderEmail: action.senderEmail,
      ok: false,
      status: null,
      reason: "request_failed",
    };
  }
}

async function unsubscribeSender({
  senderEmail,
  emailAccountId,
  emailProvider,
  logger,
}: {
  senderEmail: string;
  emailAccountId: string;
  emailProvider: EmailProvider;
  logger: Logger;
}): Promise<BulkSenderActionResult> {
  const source = await getSenderUnsubscribeSource({
    senderEmail,
    emailProvider,
    logger,
  });
  const result = await unsubscribeSenderAndMark({
    emailAccountId,
    senderEmail,
    unsubscribeLink: source.unsubscribeLink,
    listUnsubscribeHeader: source.listUnsubscribeHeader,
    logger,
  });

  if (!result.unsubscribe.success) {
    return {
      senderEmail,
      ok: false,
      status: result.status,
      reason: result.unsubscribe.reason ?? "request_failed",
    };
  }

  return { senderEmail, ok: true, status: result.status };
}

async function setStatus({
  senderEmail,
  status,
  emailAccountId,
  emailProvider,
  getSharedFilters,
}: {
  senderEmail: string;
  status: NewsletterStatus | null;
  emailAccountId: string;
  emailProvider: EmailProvider;
  getSharedFilters: () => Promise<
    Awaited<ReturnType<EmailProvider["getFiltersList"]>> | undefined
  >;
}): Promise<BulkSenderActionResult> {
  const prefetchedFilters = await getSharedFilters();
  const result = await setSenderStatusWithAutoArchive({
    emailAccountId,
    emailProvider,
    senderEmail,
    status,
    ...(prefetchedFilters ? { prefetchedFilters } : {}),
  });

  return { senderEmail, ok: true, status: result.status };
}

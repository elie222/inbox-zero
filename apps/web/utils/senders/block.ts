import { BlockedSenderKind } from "@/generated/prisma/enums";
import { isMicrosoftProvider } from "@/utils/email/provider-types";
import type { EmailFilter, EmailProvider } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import { extractErrorInfo } from "@/utils/gmail/retry";
import { GmailLabel } from "@/utils/gmail/label";
import type { Logger } from "@/utils/logger";
import { isNotFoundError } from "@/utils/outlook/errors";
import { getBlockRuleName } from "@/utils/outlook/filter";
import prisma from "@/utils/prisma";
import {
  type BlockKind,
  type BlockTarget,
  parseBlockTarget,
  toFilterFrom,
} from "@/utils/senders/block-target";

// Block sender / Block domain and the Blocked Senders list. The provider does
// the blocking with a filter (Gmail: out of the inbox into Trash; Outlook: an
// inbox rule into Junk Email). Each block is recorded so the list can show it
// and Unblock can delete the filter again. The server action, the API route
// and the MCP tools all call these helpers.

export type BlockedSenderItem = {
  id: string;
  kind: BlockKind;
  value: string;
  createdAt: string;
};

const blockedSenderSelect = {
  id: true,
  kind: true,
  value: true,
  createdAt: true,
  providerFilterId: true,
} as const;

export async function listBlockedSenders(
  emailAccountId: string,
): Promise<BlockedSenderItem[]> {
  const rows = await prisma.blockedSender.findMany({
    where: { emailAccountId },
    select: blockedSenderSelect,
    orderBy: { createdAt: "desc" },
  });
  return rows.map(toItem);
}

export async function blockSender({
  emailAccountId,
  ownEmail,
  emailProvider,
  value,
  kind,
  logger,
}: {
  emailAccountId: string;
  /** The account's own address, which can't be blocked, nor its domain. */
  ownEmail?: string | null;
  emailProvider: EmailProvider;
  value: string;
  kind?: BlockKind;
  logger: Logger;
}): Promise<
  BlockedSenderItem & {
    alreadyBlocked: boolean;
    movesTo: "trash" | "junk";
    /**
     * True for an Outlook domain block, which matches by text: blocking
     * "example.co" also catches "example.com" and "example.co.uk".
     */
    matchesLongerDomains: boolean;
  }
> {
  const parsed = parseBlockTarget(value, {
    kind,
    ownEmail,
    matchesLongerDomains: domainBlocksMatchLongerDomains(emailProvider.name),
  });
  if (!parsed.ok) throw new SafeError(parsed.message, 400);
  const { target } = parsed;

  const existing = await prisma.blockedSender.findUnique({
    where: {
      emailAccountId_value: { emailAccountId, value: target.value },
    },
    select: blockedSenderSelect,
  });

  // A block whose filter still exists is left alone: Outlook would accept a
  // second rule with the same name and orphan the first. A filter removed in
  // the provider's own settings is created again.
  const keptFilterId =
    existing?.providerFilterId &&
    (await emailProvider.hasFilter(existing.providerFilterId))
      ? existing.providerFilterId
      : null;
  const filterId =
    keptFilterId ??
    (await emailProvider.createBlockFilter({ from: toFilterFrom(target) }))
      .filterId;
  logger.info("Blocked sender", {
    kind: target.kind,
    hasFilterId: !!filterId,
    reusedFilter: !!keptFilterId,
  });

  const row = await prisma.blockedSender.upsert({
    where: {
      emailAccountId_value: { emailAccountId, value: target.value },
    },
    create: {
      emailAccountId,
      kind: toDbKind(target.kind),
      value: target.value,
      providerFilterId: filterId,
    },
    update: {
      kind: toDbKind(target.kind),
      providerFilterId: filterId,
    },
    select: blockedSenderSelect,
  });

  return {
    ...toItem(row),
    alreadyBlocked: Boolean(existing),
    // Where the provider filter sends the sender's future mail.
    movesTo: emailProvider.name === "microsoft" ? "junk" : "trash",
    matchesLongerDomains:
      target.kind === "domain" &&
      domainBlocksMatchLongerDomains(emailProvider.name),
  };
}

/**
 * Outlook inbox rules have no exact-domain condition, so a domain block there
 * matches "@domain" as text and also catches longer domains that start with it.
 */
export function domainBlocksMatchLongerDomains(
  provider: string | null | undefined,
) {
  return isMicrosoftProvider(provider);
}

/**
 * Removes the provider filter, then the record. A filter that is already gone
 * (deleted in Gmail or Outlook settings) counts as removed.
 */
export async function unblockSender({
  emailAccountId,
  emailProvider,
  id,
  value,
  logger,
}: {
  emailAccountId: string;
  emailProvider: EmailProvider;
  /** The block's ID from the list, or */
  id?: string;
  /** the blocked address or domain. */
  value?: string;
  logger: Logger;
}): Promise<BlockedSenderItem> {
  const row = await findBlock({ emailAccountId, id, value });
  if (!row) throw new SafeError("That sender is not blocked.", 404);

  const target: BlockTarget = { kind: fromDbKind(row.kind), value: row.value };
  const filterIds = row.providerFilterId
    ? [row.providerFilterId]
    : await findBlockFilterIds(emailProvider, target);

  for (const filterId of filterIds) {
    try {
      await emailProvider.deleteFilter(filterId);
    } catch (error) {
      if (!isFilterGoneError(error)) throw error;
      logger.info("Block filter was already removed");
    }
  }

  await prisma.blockedSender.delete({ where: { id: row.id } });
  return toItem(row);
}

async function findBlock({
  emailAccountId,
  id,
  value,
}: {
  emailAccountId: string;
  id?: string;
  value?: string;
}) {
  if (id) {
    return prisma.blockedSender.findFirst({
      where: { id, emailAccountId },
      select: blockedSenderSelect,
    });
  }
  if (!value) throw new SafeError("Give the block's id or value.", 400);
  const parsed = parseBlockTarget(value);
  const normalized = parsed.ok
    ? parsed.target.value
    : value.trim().toLowerCase().replace(/^@+/, "");
  return prisma.blockedSender.findUnique({
    where: { emailAccountId_value: { emailAccountId, value: normalized } },
    select: blockedSenderSelect,
  });
}

/** For blocks whose filter ID the provider didn't return when created. */
async function findBlockFilterIds(
  emailProvider: EmailProvider,
  target: BlockTarget,
) {
  const filters = await emailProvider.getFiltersList();
  return filters
    .filter(
      (filter) =>
        filter.id && isBlockFilterFor(filter, target, emailProvider.name),
    )
    .map((filter) => filter.id);
}

/**
 * Whether a provider filter is the one a block creates, and nothing broader:
 * on Gmail a filter for exactly that `from` that sends mail to Trash, on
 * Outlook the inbox rule with the block's name. A user's own archive or label
 * filter for the same sender doesn't match.
 */
export function isBlockFilterFor(
  filter: EmailFilter,
  target: BlockTarget,
  provider: string,
) {
  const from = toFilterFrom(target);
  if (isMicrosoftProvider(provider)) {
    return filter.name === getBlockRuleName(from);
  }
  return (
    filter.criteria?.from?.trim().toLowerCase() === from &&
    Boolean(filter.action?.addLabelIds?.includes(GmailLabel.TRASH))
  );
}

/**
 * Leaves out the filters that carry a recorded block, so features that manage
 * auto-archive filters (the sender's auto-archive toggle, Approve and
 * Resubscribe on the bulk unsubscribe page) neither show a block as auto
 * archive nor delete it.
 */
export async function withoutBlockFilters<T extends EmailFilter>(
  filters: T[],
  { emailAccountId, provider }: { emailAccountId: string; provider: string },
): Promise<T[]> {
  if (!filters.length) return filters;
  const blocks =
    (await prisma.blockedSender.findMany({
      where: { emailAccountId },
      select: { kind: true, value: true, providerFilterId: true },
    })) ?? [];
  if (!blocks.length) return filters;
  const blockFilterIds = new Set(
    blocks.flatMap((block) =>
      block.providerFilterId ? [block.providerFilterId] : [],
    ),
  );
  const targets: BlockTarget[] = blocks.map((block) => ({
    kind: fromDbKind(block.kind),
    value: block.value,
  }));
  return filters.filter(
    (filter) =>
      !blockFilterIds.has(filter.id) &&
      !targets.some((target) => isBlockFilterFor(filter, target, provider)),
  );
}

export function isFilterGoneError(error: unknown) {
  return isNotFoundError(error) || extractErrorInfo(error).status === 404;
}

function toItem(row: {
  id: string;
  kind: BlockedSenderKind;
  value: string;
  createdAt: Date;
}): BlockedSenderItem {
  return {
    id: row.id,
    kind: fromDbKind(row.kind),
    value: row.value,
    createdAt: row.createdAt.toISOString(),
  };
}

function toDbKind(kind: BlockKind) {
  return kind === "domain"
    ? BlockedSenderKind.DOMAIN
    : BlockedSenderKind.ADDRESS;
}

function fromDbKind(kind: BlockedSenderKind): BlockKind {
  return kind === BlockedSenderKind.DOMAIN ? "domain" : "address";
}

import type { I18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import {
  ArchiveIcon,
  BanIcon,
  CircleSlashIcon,
  GlobeIcon,
  ShieldOffIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import type { ThreadActionTarget } from "@/app/(app)/[emailAccountId]/mail/use-thread-actions";
import { getThreadSelectionKey } from "@/app/(app)/[emailAccountId]/mail/types";
import type { Command } from "@/lib/commands/types";
import { canonicalizeEmailAddress, isSameEmailAddress } from "@/utils/email";
import {
  type BlockKind,
  type BlockTarget,
  getEmailDomain,
  parseBlockTarget,
} from "@/utils/senders/block-target";

// Block sender, Block domain, the Blocked Senders list, and the choices the
// mail screen offers after Mark Spam (block?) and Unsubscribe (Mark Done all,
// Trash all, or keep). Builders return Command K commands, so every choice is
// keyboard-driven: the first is focused, Enter takes it, Escape keeps things
// as they are.

export type SenderFollowUp =
  | {
      kind: "spam";
      id: string;
      emailAccountId: string;
      ownEmail?: string;
      senders: string[];
    }
  | {
      kind: "unsubscribe";
      id: string;
      emailAccountId: string;
      sender: string;
      senderName: string;
      /** What Cmd+U did before asking: unsubscribed, opened the sender's page, or blocked. */
      outcome: "unsubscribed" | "page" | "blocked";
    };

export type BlockCandidates = {
  emailAccountId: string;
  ownEmail?: string;
  senders: string[];
};

type CandidateTarget = {
  selection: { emailAccountId: string };
  messages: ReadonlyArray<{ headers: { from: string } }>;
};

/**
 * The senders of the targeted conversations: for each, the newest message the
 * account didn't send itself. Null when the targets span accounts (a block
 * belongs to one mailbox) or no sender can be found.
 */
export function getBlockCandidates(
  targets: readonly CandidateTarget[],
  getOwnEmail: (emailAccountId: string) => string | undefined,
): BlockCandidates | null {
  const emailAccountId = targets[0]?.selection.emailAccountId;
  if (
    !emailAccountId ||
    targets.some((target) => target.selection.emailAccountId !== emailAccountId)
  )
    return null;
  const ownEmail = getOwnEmail(emailAccountId);
  const senders = new Set<string>();
  for (const target of targets) {
    const received = [...target.messages]
      .reverse()
      .find(
        (message) =>
          message.headers.from &&
          !(ownEmail && isSameEmailAddress(message.headers.from, ownEmail)),
      );
    const address = canonicalizeEmailAddress(received?.headers.from ?? "");
    if (address) senders.add(address);
  }
  if (!senders.size) return null;
  return { emailAccountId, ownEmail, senders: [...senders] };
}

/**
 * The block candidates for the conversations an action actually queued, so a
 * follow-up never offers to block senders whose conversations it didn't touch.
 * Null when nothing queued.
 */
export function getQueuedBlockCandidates<
  T extends CandidateTarget & { key: string },
>(
  targets: readonly T[],
  queuedKeys: readonly string[] | undefined,
  getOwnEmail: (emailAccountId: string) => string | undefined,
): BlockCandidates | null {
  if (!queuedKeys?.length) return null;
  const queued = new Set(queuedKeys);
  return getBlockCandidates(
    targets.filter((target) => queued.has(target.key)),
    getOwnEmail,
  );
}

export type BlockOptions = {
  addresses: string[];
  domains: string[];
  /** Domains left out because many unrelated people send from them. */
  sharedDomains: string[];
};

/** What can still be blocked for these senders, leaving out existing blocks. */
export function getBlockOptions(
  candidates: Pick<BlockCandidates, "senders" | "ownEmail">,
  existingBlocks: readonly BlockTarget[] = [],
  /** The provider matches a domain block as text (Outlook). */
  matchesLongerDomains = false,
): BlockOptions {
  const isBlocked = (target: BlockTarget) =>
    existingBlocks.some(
      (block) => block.kind === target.kind && block.value === target.value,
    );
  const addresses = new Set<string>();
  const domains = new Set<string>();
  const sharedDomains = new Set<string>();
  for (const sender of candidates.senders) {
    const domainBlocked = isBlocked({
      kind: "domain",
      value: getEmailDomain(sender),
    });
    const address = parseBlockTarget(sender, {
      kind: "address",
      ownEmail: candidates.ownEmail,
    });
    if (address.ok && !isBlocked(address.target) && !domainBlocked)
      addresses.add(address.target.value);
    const domain = parseBlockTarget(sender, {
      kind: "domain",
      ownEmail: candidates.ownEmail,
      matchesLongerDomains,
    });
    if (domain.ok) {
      if (!isBlocked(domain.target)) domains.add(domain.target.value);
    } else if (domain.reason === "shared_domain") {
      sharedDomains.add(getEmailDomain(sender));
    }
  }
  return {
    addresses: [...addresses],
    domains: [...domains],
    sharedDomains: [...sharedDomains],
  };
}

export function hasBlockOptions(options: BlockOptions) {
  return options.addresses.length > 0 || options.domains.length > 0;
}

/** "Block sender" and "Block domain" for the targeted conversations. */
export function buildBlockCommands({
  i18n,
  options,
  onBlock,
  domainMatchesLongerDomains = false,
  idPrefix = "mail-block",
  section = "actions",
  priority = 12,
}: {
  i18n: I18n;
  options: BlockOptions;
  onBlock: (kind: BlockKind, values: string[]) => void;
  /** Outlook matches a domain block as text, catching longer domains too. */
  domainMatchesLongerDomains?: boolean;
  idPrefix?: string;
  section?: Command["section"];
  priority?: number;
}): Command[] {
  const commands: Command[] = [];
  if (options.addresses.length) {
    commands.push({
      id: `${idPrefix}-sender`,
      label:
        options.addresses.length === 1
          ? t(i18n)`Block sender`
          : t(i18n)`Block ${options.addresses.length} senders`,
      description: describeList(options.addresses),
      icon: BanIcon,
      section,
      priority,
      keywords: ["block", "sender", "address", "spam", "junk"],
      action: () => onBlock("address", options.addresses),
    });
  }
  if (options.domains.length) {
    commands.push({
      id: `${idPrefix}-domain`,
      label:
        options.domains.length === 1
          ? t(i18n)`Block domain`
          : t(i18n)`Block ${options.domains.length} domains`,
      description: domainMatchesLongerDomains
        ? t(
            i18n,
          )`${describeList(options.domains)}, and longer domains that start with it (Outlook matches by text)`
        : describeList(options.domains),
      icon: GlobeIcon,
      section,
      priority: priority + 0.1,
      keywords: ["block", "domain", "company", "spam", "junk"],
      action: () => onBlock("domain", options.domains),
    });
  } else if (options.sharedDomains.length) {
    commands.push({
      id: `${idPrefix}-domain`,
      label: t(i18n)`Block domain`,
      description: t(
        i18n,
      )`${describeList(options.sharedDomains)} is shared by many senders`,
      icon: GlobeIcon,
      section,
      priority: priority + 0.1,
      keywords: ["block", "domain"],
      disabled: true,
      action: () => {},
    });
  }
  return commands;
}

/** After Mark Spam: block the address, the domain, or neither. */
export function buildSpamFollowUpPalette({
  i18n,
  options,
  onBlock,
  onDismiss,
  domainMatchesLongerDomains,
}: {
  i18n: I18n;
  options: BlockOptions;
  onBlock: (kind: BlockKind, values: string[]) => void;
  onDismiss: () => void;
  domainMatchesLongerDomains?: boolean;
}): Command[] {
  const blocks = buildBlockCommands({
    i18n,
    options,
    onBlock,
    domainMatchesLongerDomains,
    idPrefix: "spam-follow-up-block",
    priority: 0,
  }).map((command) => ({
    ...command,
    label:
      command.id === "spam-follow-up-block-sender"
        ? options.addresses.length === 1
          ? t(i18n)`Block address`
          : t(i18n)`Block ${options.addresses.length} addresses`
        : command.label,
  }));
  return [
    ...blocks,
    {
      id: "spam-follow-up-dismiss",
      label: t(i18n)`Don't block`,
      icon: XIcon,
      section: "actions",
      priority: 1,
      keywords: ["no", "keep", "skip", "cancel"],
      action: onDismiss,
    },
  ];
}

/** After Unsubscribe: Mark Done all, Trash all, or keep the mail. */
export function buildUnsubscribeFollowUpPalette({
  i18n,
  followUp,
  onMarkDoneAll,
  onTrashAll,
  onKeep,
}: {
  i18n: I18n;
  followUp: Extract<SenderFollowUp, { kind: "unsubscribe" }>;
  onMarkDoneAll: () => void;
  onTrashAll: () => void;
  onKeep: () => void;
}): Command[] {
  const sender = followUp.sender;
  return [
    {
      id: "unsubscribe-follow-up-done-all",
      label: t(i18n)`Mark done all`,
      description: t(i18n)`Every conversation from ${sender} in the inbox`,
      icon: ArchiveIcon,
      section: "actions",
      priority: 0,
      keywords: ["done", "archive", "all", "sender"],
      action: onMarkDoneAll,
    },
    {
      id: "unsubscribe-follow-up-trash-all",
      label: t(i18n)`Trash all`,
      description: t(i18n)`Every conversation from ${sender}`,
      icon: Trash2Icon,
      section: "actions",
      priority: 1,
      keywords: ["trash", "delete", "all", "sender"],
      action: onTrashAll,
    },
    {
      id: "unsubscribe-follow-up-keep",
      label: t(i18n)`Keep conversations`,
      icon: XIcon,
      section: "actions",
      priority: 2,
      keywords: ["keep", "no", "skip", "cancel"],
      action: onKeep,
    },
  ];
}

/** The heading over the follow-up choices. */
export function getFollowUpHeading(i18n: I18n, followUp: SenderFollowUp) {
  if (followUp.kind === "spam") {
    return t(i18n)`${plural(followUp.senders.length, {
      one: "Marked spam. Block the sender?",
      other: "Marked spam. Block the senders?",
    })}`;
  }
  const name = followUp.senderName || followUp.sender;
  switch (followUp.outcome) {
    case "blocked":
      return t(i18n)`Blocked ${name}. What about their conversations?`;
    case "page":
      return t(
        i18n,
      )`Opened ${name}'s unsubscribe page. What about their conversations?`;
    default:
      return t(
        i18n,
      )`Unsubscribed from ${name}. What about their conversations?`;
  }
}

export type BlockedSenderListItem = BlockTarget & { id: string };

/** Command K's Blocked Senders page: one Unblock command per block. */
export function buildBlockedSendersPalette({
  i18n,
  blockedSenders,
  onUnblock,
}: {
  i18n: I18n;
  blockedSenders: readonly BlockedSenderListItem[];
  onUnblock: (block: BlockedSenderListItem) => void;
}): Command[] {
  return blockedSenders.map((block, index) => ({
    id: `blocked-sender-${block.id}`,
    label: t(i18n)`Unblock ${block.value}`,
    description: block.kind === "domain" ? t(i18n)`Domain` : t(i18n)`Address`,
    icon: block.kind === "domain" ? CircleSlashIcon : ShieldOffIcon,
    section: "actions",
    priority: index,
    keywords: ["unblock", block.value, block.kind],
    closeOnSelect: false,
    action: () => onUnblock(block),
  }));
}

/**
 * Engine targets for a sender's conversations fetched from the provider, keyed
 * the way the list keys rows so Undo can put them back in view.
 */
export function senderThreadsToTargets(
  threads: ReadonlyArray<{
    id: string;
    messages: ReadonlyArray<{ id: string; labelIds?: string[] | null }>;
  }>,
  emailAccountId: string,
  { combinedList }: { combinedList: boolean },
): ThreadActionTarget[] {
  return threads
    .filter((thread) => thread.messages.length > 0)
    .map((thread) => ({
      emailAccountId,
      key: combinedList
        ? (getThreadSelectionKey({ emailAccountId, threadId: thread.id }) ??
          thread.id)
        : thread.id,
      labelIds: [
        ...new Set(
          thread.messages.flatMap((message) => message.labelIds ?? []),
        ),
      ],
      messageIds: [...new Set(thread.messages.map((message) => message.id))],
      threadId: thread.id,
    }));
}

function describeList(values: string[]) {
  return values.length > 2
    ? `${values.slice(0, 2).join(", ")} +${values.length - 2}`
    : values.join(", ");
}

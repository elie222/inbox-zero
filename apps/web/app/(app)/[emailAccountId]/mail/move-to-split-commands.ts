import type { I18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
import { InboxIcon, StarIcon } from "lucide-react";
import type { Command } from "@/lib/commands/types";
import { extractEmailAddress, isSameEmailAddress } from "@/utils/email";
import { GmailLabel } from "@/utils/gmail/label";
import {
  getEmailDomain,
  isSharedMailDomain,
} from "@/utils/senders/block-target";
import type { MailSplit } from "@/utils/split-inbox/split-query";
import { MailSplitFilterKind } from "@/generated/prisma/enums";

export type SplitTarget = "important" | "other";
export type MoveScope = "thread" | "sender" | "domain";
export type MoveSender = { address: string; domain?: string };

type SenderMessage = { headers: { from?: string | null } };

/** The split Gmail's importance marker defines, as the library adds it. */
export function isImportantSplit(split: Pick<MailSplit, "filters">) {
  return (
    split.filters.length === 1 &&
    split.filters[0].kind === MailSplitFilterKind.LABEL &&
    split.filters[0].value === GmailLabel.IMPORTANT
  );
}

/** The latest sender who isn't the mailbox owner, and their domain. */
export function resolveMoveSender(
  messages: SenderMessage[],
  userEmail: string,
): MoveSender | null {
  for (const message of [...messages].reverse()) {
    const address = extractEmailAddress(message.headers.from ?? "");
    if (!address || isSameEmailAddress(address, userEmail)) continue;
    const domain = address.split("@").at(-1)?.toLowerCase();
    // A shared mail domain (gmail.com) or the user's own domain covers
    // unrelated people, so only the sender can be moved; the server refuses
    // the domain too.
    const movable =
      domain?.includes(".") &&
      !isSharedMailDomain(domain) &&
      domain !== getEmailDomain(userEmail);
    return {
      address: address.toLowerCase(),
      domain: movable ? domain : undefined,
    };
  }
  return null;
}

/**
 * ⌘K's Move to Important / Move to Other: for the selected conversations,
 * and with one conversation also for its sender and the sender's domain.
 */
export function buildMoveToSplitCommands({
  moveToSplit,
  sender,
  targetCount,
  i18n,
}: {
  moveToSplit: (target: SplitTarget, scope: MoveScope) => void;
  sender?: MoveSender;
  targetCount: number;
  i18n: I18n;
}): Command[] {
  const commands: Command[] = [];
  for (const target of ["important", "other"] as const) {
    const icon = target === "important" ? StarIcon : InboxIcon;
    const keywords =
      target === "important"
        ? ["move", "important", "split", "focused", "priority"]
        : ["move", "other", "split", "unimportant", "later"];
    commands.push({
      id: `mail-move-to-${target}`,
      label:
        target === "important"
          ? t(i18n)`${plural(targetCount, {
              one: "Move to Important",
              other: "Move # conversations to Important",
            })}`
          : t(i18n)`${plural(targetCount, {
              one: "Move to Other",
              other: "Move # conversations to Other",
            })}`,
      icon,
      section: "actions",
      priority: 4,
      keywords,
      action: () => moveToSplit(target, "thread"),
    });
    if (targetCount !== 1 || !sender) continue;
    const { address, domain } = sender;
    commands.push({
      id: `mail-move-sender-to-${target}`,
      label:
        target === "important"
          ? t(i18n)`Move all from ${address} to Important`
          : t(i18n)`Move all from ${address} to Other`,
      icon,
      section: "actions",
      priority: 5,
      keywords: [...keywords, "sender", "always", address],
      action: () => moveToSplit(target, "sender"),
    });
    if (!domain) continue;
    commands.push({
      id: `mail-move-domain-to-${target}`,
      label:
        target === "important"
          ? t(i18n)`Move all from @${domain} to Important`
          : t(i18n)`Move all from @${domain} to Other`,
      icon,
      section: "actions",
      priority: 5,
      keywords: [...keywords, "domain", "company", domain],
      action: () => moveToSplit(target, "domain"),
    });
  }
  return commands;
}

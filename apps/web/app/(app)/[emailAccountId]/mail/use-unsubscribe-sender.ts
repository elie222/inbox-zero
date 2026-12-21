"use client";

import { useLingui } from "@lingui/react/macro";
import { useCallback, useState } from "react";
import useSWR from "swr";
import { useSetAtom } from "jotai";
import { toast } from "sonner";
import { useBlockSenders } from "@/app/(app)/[emailAccountId]/mail/use-block-senders";
import { usePremiumModal } from "@/app/(app)/premium/PremiumModal";
import type { NewsletterStatsResponse } from "@/app/api/user/stats/newsletters/route";
import { useBlockedSenders } from "@/hooks/useBlockedSenders";
import { usePremium } from "@/hooks/usePremium";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useArchiveSenderQueueActions } from "@/store/archive-sender-queue";
import { senderFollowUpAtom } from "@/store/command-palette";
import { decrementUnsubscribeCreditAction } from "@/utils/actions/premium";
import {
  setSenderStatusAction,
  unsubscribeSenderAction,
} from "@/utils/actions/unsubscriber";
import {
  canonicalizeEmailAddress,
  extractEmailAddress,
  extractNameFromEmail,
} from "@/utils/email";
import { assertActionSucceeded, captureException } from "@/utils/error";
import { NewsletterStatus } from "@/generated/prisma/enums";
import {
  getHttpUnsubscribeLink,
  getUserFacingUnsubscribeLink,
} from "@/utils/parse/unsubscribe";
import type { ParsedMessage } from "@/utils/types";
import { findBlockForSender } from "@/utils/senders/block-target";
import { createSearchParams } from "@/utils/url";
import { randomUuid } from "@/utils/uuid";

/**
 * Sender actions shared by the mail list and reader.
 *
 * The message's `List-Unsubscribe` header is available immediately. When the
 * sender is targeted, the client also checks the sender stats used by bulk unsubscribe
 * so a previously indexed link from the message body remains available here.
 *
 * A one-click header is unsubscribed server-side and the sender is marked; when
 * that fails, or when the sender only offers a mailto, the user gets the link.
 * A sender with no unsubscribe link is blocked instead (a provider filter, see
 * utils/senders/block). Either way Command K then offers Superhuman's
 * follow-up: Mark Done all, Trash all, or keep the conversations.
 */
export function useUnsubscribeSender(
  message: Pick<ParsedMessage, "headers" | "threadId"> | null,
) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const { hasUnsubscribeAccess, mutate: refetchPremium } = usePremium();
  const { PremiumModal, openModal } = usePremiumModal();
  const { queueArchiveSenders } = useArchiveSenderQueueActions(emailAccountId);
  const [updatedAutoArchive, setUpdatedAutoArchive] = useState<{
    sender: string;
    enabled: boolean;
  } | null>(null);
  const [isUpdatingAutoArchive, setIsUpdatingAutoArchive] = useState(false);
  const [isBlocking, setIsBlocking] = useState(false);
  const setSenderFollowUp = useSetAtom(senderFollowUpAtom);
  const { blockSenders } = useBlockSenders();

  const listUnsubscribeHeader = message?.headers["list-unsubscribe"] ?? null;
  const from = message?.headers.from ?? "";
  const senderEmail = extractEmailAddress(from);
  const senderName = extractNameFromEmail(from);
  const senderStatsUrl = senderEmail
    ? `/api/user/stats/newsletters?${createSearchParams({
        types: [],
        search: senderEmail,
        orderBy: "emails",
        orderDirection: "desc",
        includeMissingUnsubscribe: true,
      })}`
    : null;
  const {
    data: senderStats,
    mutate: refetchSenderStats,
    isLoading: isSenderStatsLoading,
  } = useSWR<NewsletterStatsResponse>(
    senderStatsUrl ? [senderStatsUrl, emailAccountId] : null,
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
    },
  );
  const canonicalSenderEmail = canonicalizeEmailAddress(senderEmail);
  const sender = senderStats?.newsletters.find(
    (sender) => sender.name === canonicalSenderEmail,
  );
  const unsubscribeLink = sender?.unsubscribeLink;
  const httpLink = getHttpUnsubscribeLink({
    unsubscribeLink,
    listUnsubscribeHeader,
  });
  const userFacingLink = getUserFacingUnsubscribeLink({
    unsubscribeLink,
    listUnsubscribeHeader,
  });
  const canUnsubscribe = Boolean(senderEmail && userFacingLink);
  const updatedAutoArchiveEnabled =
    updatedAutoArchive?.sender === canonicalSenderEmail
      ? updatedAutoArchive.enabled
      : undefined;
  const isAutoArchived =
    updatedAutoArchiveEnabled ??
    (senderStats?.searchedSenderStatus === NewsletterStatus.AUTO_ARCHIVED ||
      Boolean(sender?.autoArchived));
  const isAutoArchiveStatusLoading = Boolean(
    senderEmail && !senderStats && updatedAutoArchiveEnabled === undefined,
  );
  const { data: blockedSendersData } = useBlockedSenders(emailAccountId, {
    enabled: Boolean(senderEmail),
  });
  const isBlockStatusLoading = Boolean(senderEmail && !blockedSendersData);
  const isBlocked = Boolean(
    senderEmail &&
      blockedSendersData &&
      findBlockForSender(blockedSendersData.blockedSenders, senderEmail),
  );

  const offerFollowUp = useCallback(
    (outcome: "unsubscribed" | "page" | "blocked") => {
      if (!senderEmail) return;
      setSenderFollowUp({
        kind: "unsubscribe",
        id: randomUuid(),
        emailAccountId,
        sender: senderEmail,
        senderName,
        outcome,
      });
    },
    [emailAccountId, senderEmail, senderName, setSenderFollowUp],
  );

  // Superhuman's Cmd+U on a sender with nothing to unsubscribe from: a real
  // block, so new mail never reaches the inbox (Gmail: Trash, Outlook: Junk).
  const onBlockSender = useCallback(async () => {
    if (!senderEmail || isBlocking || isBlocked || isBlockStatusLoading) return;
    setIsBlocking(true);
    try {
      const blocked = await blockSenders({
        emailAccountId,
        kind: "address",
        values: [canonicalSenderEmail],
      });
      if (blocked) offerFollowUp("blocked");
    } finally {
      setIsBlocking(false);
    }
  }, [
    blockSenders,
    canonicalSenderEmail,
    emailAccountId,
    isBlocked,
    isBlockStatusLoading,
    isBlocking,
    offerFollowUp,
    senderEmail,
  ]);

  const onToggleAutoArchive = useCallback(async () => {
    if (!senderEmail || isAutoArchiveStatusLoading || isUpdatingAutoArchive)
      return;

    if (!isAutoArchived && !hasUnsubscribeAccess) {
      openModal();
      return;
    }

    setIsUpdatingAutoArchive(true);
    const toastId = toast.loading(
      isAutoArchived
        ? t`Disabling auto archive for ${senderName}`
        : t`Enabling auto archive for ${senderName}`,
    );

    try {
      const result = await setSenderStatusAction(emailAccountId, {
        senderEmail,
        status: isAutoArchived ? null : NewsletterStatus.AUTO_ARCHIVED,
      });
      assertActionSucceeded(result);
      refetchSenderStats().catch(captureException);
      setUpdatedAutoArchive({
        sender: canonicalSenderEmail,
        enabled: !isAutoArchived,
      });
    } catch (error) {
      captureException(error);
      toast.error(
        isAutoArchived
          ? t`Couldn't disable auto archive for ${senderName}`
          : t`Couldn't enable auto archive for ${senderName}`,
        { id: toastId },
      );
      return;
    } finally {
      setIsUpdatingAutoArchive(false);
    }

    if (isAutoArchived) {
      toast.success(
        t`Future emails from ${senderName} will stay in the inbox`,
        {
          id: toastId,
        },
      );
      return;
    }

    toast.success(t`Future emails from ${senderName} will be archived`, {
      id: toastId,
    });

    // These follow-up tasks do not change the provider filter that was just
    // committed, so their failures must not report the enable as unsuccessful.
    queueArchiveSenders({ senders: [senderEmail] }).catch(captureException);
    decrementUnsubscribeCreditAction()
      .then(() => refetchPremium())
      .catch(captureException);
  }, [
    canonicalSenderEmail,
    refetchSenderStats,
    emailAccountId,
    hasUnsubscribeAccess,
    isAutoArchived,
    isAutoArchiveStatusLoading,
    isUpdatingAutoArchive,
    openModal,
    queueArchiveSenders,
    refetchPremium,
    senderEmail,
    senderName,
    t,
  ]);

  const onUnsubscribe = useCallback(async () => {
    if (
      !senderEmail ||
      isUpdatingAutoArchive ||
      (isSenderStatsLoading && !httpLink)
    )
      return;
    if (!canUnsubscribe) {
      await onBlockSender();
      return;
    }
    if (!userFacingLink) return;

    if (!hasUnsubscribeAccess) {
      openModal();
      return;
    }

    // Sending the user to a mailto they have to compose is the last resort: an
    // http link opens a page that finishes the job, so it wins when both exist.
    const manualLink = httpLink ?? userFacingLink;

    if (!httpLink) {
      openUnsubscribePage(userFacingLink);
      offerFollowUp("page");
      return;
    }

    const toastId = toast.loading(t`Unsubscribing from ${senderName}`);
    const failed = () =>
      toast.error(t`Couldn't unsubscribe from ${senderName}`, {
        id: toastId,
        action: {
          label: t`Open page`,
          onClick: () => openUnsubscribePage(manualLink),
        },
      });

    try {
      const result = await unsubscribeSenderAction(emailAccountId, {
        senderEmail,
        unsubscribeLink,
        listUnsubscribeHeader,
      });
      if (!result?.data?.unsubscribe.success) {
        failed();
        return;
      }
    } catch {
      failed();
      return;
    }

    toast.success(t`Unsubscribed from ${senderName}`, { id: toastId });

    offerFollowUp("unsubscribed");

    // Metering happens after the fact, and neither half changes what the user
    // just saw: a failure here must not read as a failed unsubscribe.
    decrementUnsubscribeCreditAction()
      .then(() => refetchPremium())
      .catch(() => {});
  }, [
    canUnsubscribe,
    isSenderStatsLoading,
    isUpdatingAutoArchive,
    offerFollowUp,
    onBlockSender,
    emailAccountId,
    hasUnsubscribeAccess,
    httpLink,
    listUnsubscribeHeader,
    openModal,
    refetchPremium,
    senderEmail,
    senderName,
    unsubscribeLink,
    userFacingLink,
    t,
  ]);

  return {
    isUnsubscribeDisabled:
      isUpdatingAutoArchive ||
      isBlocking ||
      (isSenderStatsLoading && !httpLink) ||
      (!canUnsubscribe && (isBlockStatusLoading || isBlocked)),
    unsubscribeLabel: canUnsubscribe
      ? t`Unsubscribe`
      : isBlocked
        ? t`Sender blocked`
        : t`Block sender`,
    canUnsubscribe,
    canManageAutoArchive: Boolean(senderEmail),
    isAutoArchived,
    isAutoArchiveStatusLoading,
    isUpdatingAutoArchive,
    onToggleAutoArchive,
    onUnsubscribe,
    PremiumModal,
  };
}

function openUnsubscribePage(link: string) {
  window.open(link, "_blank", "noopener,noreferrer");
}

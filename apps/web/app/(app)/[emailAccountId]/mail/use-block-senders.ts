"use client";

import { useLingui } from "@lingui/react/macro";
import { useCallback } from "react";
import { toast } from "sonner";
import { useRefreshBlockedSenders } from "@/hooks/useBlockedSenders";
import { blockSenderAction, unblockSenderAction } from "@/utils/actions/block";
import { getActionErrorMessage } from "@/utils/error";
import type { BlockKind } from "@/utils/senders/block-target";

/**
 * Block and Unblock with progress and outcome toasts. Blocking several values
 * (Block sender on a multi-selection) carries on past a failure and reports
 * it at the end.
 */
export function useBlockSenders() {
  const { t } = useLingui();
  const refreshBlockedSenders = useRefreshBlockedSenders();

  const blockSenders = useCallback(
    async ({
      emailAccountId,
      kind,
      values,
    }: {
      emailAccountId: string;
      kind: BlockKind;
      values: string[];
    }) => {
      if (!values.length) return false;
      const label =
        values.length === 1
          ? values[0]
          : kind === "domain"
            ? t`${values.length} domains`
            : t`${values.length} senders`;
      const toastId = toast.loading(t`Blocking ${label}`);
      let blocked = 0;
      let movesTo: "trash" | "junk" = "trash";
      let matchesLongerDomains = false;
      const errors: string[] = [];

      for (const value of values) {
        try {
          const result = await blockSenderAction(emailAccountId, {
            value,
            kind,
          });
          if (!result?.data) {
            errors.push(
              getActionErrorMessage(result ?? {}, t`Couldn't block ${value}`),
            );
            continue;
          }
          movesTo = result.data.movesTo;
          matchesLongerDomains ||= result.data.matchesLongerDomains;
          blocked += 1;
        } catch {
          errors.push(t`Couldn't block ${value}`);
        }
      }

      refreshBlockedSenders(emailAccountId);

      if (blocked) {
        toast.success(
          movesTo === "junk"
            ? t`Blocked ${label}. New mail goes to Junk Email.`
            : t`Blocked ${label}. New mail goes to Trash.`,
          {
            id: toastId,
            description: matchesLongerDomains
              ? t`Outlook matches a domain as text, so longer domains that start with it are blocked too.`
              : undefined,
          },
        );
      } else {
        toast.dismiss(toastId);
      }
      if (errors.length) toast.error(errors.join(" "));
      return blocked > 0;
    },
    [refreshBlockedSenders, t],
  );

  const unblockSender = useCallback(
    async ({
      emailAccountId,
      id,
      value,
    }: {
      emailAccountId: string;
      id: string;
      value: string;
    }) => {
      const toastId = toast.loading(t`Unblocking ${value}`);
      try {
        const result = await unblockSenderAction(emailAccountId, { id });
        if (!result?.data) {
          toast.error(
            getActionErrorMessage(result ?? {}, t`Couldn't unblock ${value}`),
            { id: toastId },
          );
          return false;
        }
      } catch {
        toast.error(t`Couldn't unblock ${value}`, { id: toastId });
        return false;
      } finally {
        refreshBlockedSenders(emailAccountId);
      }
      toast.success(t`Unblocked ${value}. New mail reaches the inbox again.`, {
        id: toastId,
      });
      return true;
    },
    [refreshBlockedSenders, t],
  );

  return { blockSenders, unblockSender };
}

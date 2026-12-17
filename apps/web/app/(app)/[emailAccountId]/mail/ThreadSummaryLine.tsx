"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { SparklesIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import useSWR from "swr";
import type { ThreadMessage } from "@/components/email-list/types";
import { Tooltip } from "@/components/Tooltip";
import { usePremium } from "@/hooks/usePremium";
import { summarizeThreadAction } from "@/utils/actions/thread-summary";
import { getActionErrorMessage } from "@/utils/error";
import { GmailLabel } from "@/utils/gmail/label";
import {
  estimateBodyLength,
  isThreadSummaryEligible,
} from "@/utils/thread-summary/eligibility";

/**
 * Auto Summarize: the AI's one line on where a long conversation stands,
 * shown above it as soon as it opens. The server keeps the line until a new
 * message arrives, and the key below changes with the newest message so a
 * reply brings a fresh one.
 */

// A stored summary, or a stored verdict that the thread is too short, answers
// quickly; the loading row waits this long so those never flash it.
export const SUMMARY_LOADING_ROW_DELAY_MS = 400;
export function ThreadSummaryLine({
  emailAccountId,
  messages,
  onHide,
}: {
  emailAccountId: string;
  messages: ThreadMessage[];
  onHide?: () => void;
}) {
  const { t } = useLingui();
  const { data, isLoading } = useThreadSummary({ emailAccountId, messages });
  const showLoading = useDelayedFlag(isLoading, SUMMARY_LOADING_ROW_DELAY_MS);

  if (isLoading && !showLoading) return null;
  if (isLoading)
    return (
      <SummaryRow>
        <span className="animate-pulse text-muted-foreground">
          <Trans>Summarizing…</Trans>
        </span>
      </SummaryRow>
    );
  if (data?.status !== "ready") return null;

  return (
    <SummaryRow>
      <p className="min-w-0 flex-1 text-foreground/90">{data.summary}</p>
      {onHide && (
        <Tooltip shortcuts={[{ id: "toggleAutoSummarize", label: t`Hide` }]}>
          <button
            type="button"
            onClick={onHide}
            aria-label={t`Hide Auto Summarize`}
            className="-my-0.5 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <XIcon className="size-3.5" />
          </button>
        </Tooltip>
      )}
    </SummaryRow>
  );
}

function useThreadSummary({
  emailAccountId,
  messages,
}: {
  emailAccountId: string;
  messages: ThreadMessage[];
}) {
  const { hasAiAccess, isLoading: isLoadingPremium } = usePremium();
  const received = messages.filter(
    (message) => !message.labelIds?.includes(GmailLabel.DRAFT),
  );
  const lastMessage = received.at(-1);
  const eligible = isThreadSummaryEligible({
    messageCount: received.length,
    longestBodyLength: Math.max(0, ...received.map(estimateBodyLength)),
  });
  const key =
    eligible && hasAiAccess && !isLoadingPremium && lastMessage
      ? ([
          "thread-summary",
          emailAccountId,
          lastMessage.threadId,
          lastMessage.id,
        ] as const)
      : null;

  return useSWR(
    key,
    async ([, accountId, threadId, lastMessageId]) => {
      const result = await summarizeThreadAction(accountId, {
        threadId,
        lastMessageId,
      });
      if (!result?.data) throw new Error(getActionErrorMessage(result));
      return result.data;
    },
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
      shouldRetryOnError: false,
    },
  );
}

function useDelayedFlag(active: boolean, delayMs: number) {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    setElapsed(false);
    if (!active) return;
    const timer = setTimeout(() => setElapsed(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return active && elapsed;
}

function SummaryRow({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="mt-2 flex items-start gap-2 rounded-lg bg-muted/50 px-3 py-2 text-sm"
      data-testid="thread-summary"
    >
      <SparklesIcon
        aria-hidden
        className="mt-0.5 size-3.5 shrink-0 text-blue-600 dark:text-blue-400"
      />
      {children}
    </div>
  );
}

"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { SparklesIcon } from "lucide-react";
import { useEffect } from "react";
import useSWR from "swr";
import {
  clearInstantReplies,
  publishInstantReplies,
  setInstantReplyHighlight,
  useInstantReplies,
} from "@/app/(app)/[emailAccountId]/mail/instant-reply-store";
import { getShortcutHint } from "@/lib/shortcuts/registry";
import { getReplySuggestionsAction } from "@/utils/actions/ai-compose";
import { cn } from "@/utils";

export type InstantReplyMode = "replyAll" | "reply" | "forward";

type ReplySuggestionsData = {
  messageId: string | null;
  suggestions: string[];
};

/**
 * Superhuman's Instant Reply: three short replies under a conversation whose
 * latest message waits for the user. Asked for when the conversation is shown
 * and cached on the server per message, so reopening costs nothing. Using one
 * opens the composer with it; nothing is sent.
 */
export function InstantReplyBar({
  emailAccountId,
  threadId,
  messageId,
  onUse,
  load = getReplySuggestionsAction,
}: {
  emailAccountId: string;
  threadId: string;
  messageId: string;
  onUse: (text: string, mode: InstantReplyMode) => void;
  load?: typeof getReplySuggestionsAction;
}) {
  const { t } = useLingui();
  // No placeholder while loading: most automated mail gets no suggestions,
  // and the suggestions simply appear when they are ready.
  const { data } = useSWR(
    ["instant-replies", emailAccountId, threadId, messageId],
    async () => {
      const result = await load(emailAccountId, { threadId });
      // No AI access, or the provider failed: the bar just stays away.
      return (result?.data as ReplySuggestionsData | undefined) ?? null;
    },
    {
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
      shouldRetryOnError: false,
    },
  );
  const suggestions =
    data && (!data.messageId || data.messageId === messageId)
      ? data.suggestions
      : [];

  const suggestionsKey = JSON.stringify(suggestions);
  useEffect(() => {
    const list = JSON.parse(suggestionsKey) as string[];
    if (list.length) publishInstantReplies(threadId, messageId, list);
    else clearInstantReplies(threadId);
  }, [threadId, messageId, suggestionsKey]);
  useEffect(() => () => clearInstantReplies(threadId), [threadId]);

  const state = useInstantReplies(threadId);
  const tabKey = getShortcutHint("nextInstantReply");
  const highlighted = state?.messageId === messageId ? state.highlighted : null;

  if (!suggestions.length) return null;

  return (
    <section
      aria-label={t`Instant Reply`}
      className="mt-3 rounded-lg border border-border bg-card px-3 py-2"
      data-instant-replies=""
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 text-muted-foreground text-xs">
        <span className="flex items-center gap-1.5 font-medium">
          <SparklesIcon className="size-3.5 text-blue-600" />
          <Trans>Instant Reply</Trans>
        </span>
        <span>
          {highlighted === null
            ? t`${tabKey} to choose`
            : t`Enter to reply all · R to reply · F to forward · Esc to cancel`}
        </span>
      </div>
      <div className="flex flex-col gap-1 sm:flex-row sm:flex-wrap">
        {suggestions.map((suggestion, index) => (
          <button
            aria-pressed={highlighted === index}
            className={cn(
              "rounded-md border px-2.5 py-1 text-left text-sm transition-colors",
              highlighted === index
                ? "border-blue-500 bg-blue-500/10 text-foreground ring-1 ring-blue-500"
                : "border-border bg-muted/40 text-foreground/80 hover:bg-muted",
            )}
            key={suggestion}
            onClick={() => {
              setInstantReplyHighlight(threadId, index);
              onUse(suggestion, "replyAll");
            }}
            // Clicking must not take focus: keys stay with the mail screen.
            onMouseDown={(event) => event.preventDefault()}
            tabIndex={-1}
            type="button"
          >
            {suggestion}
          </button>
        ))}
      </div>
    </section>
  );
}

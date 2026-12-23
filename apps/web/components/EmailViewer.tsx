"use client";

import { useCallback } from "react";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { useDisplayedEmail } from "@/hooks/useDisplayedEmail";
import { EmailThread } from "@/components/email-list/EmailThread";
import { useThread } from "@/hooks/useThread";
import { LoadingContent } from "@/components/LoadingContent";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { useAccount } from "@/providers/EmailAccountProvider";
import { isGoogleProvider } from "@/utils/email/provider-types";

export function EmailViewer() {
  const { provider } = useAccount();

  const {
    threadId,
    showEmail,
    showReplyButton,
    autoOpenForwardForMessageId,
    autoOpenReplyForMessageId,
  } = useDisplayedEmail();

  const hideEmail = useCallback(() => showEmail(null), [showEmail]);
  const supportsViewerReplies = isGoogleProvider(provider);

  return (
    <Sheet open={!!threadId} onOpenChange={hideEmail}>
      <SheetContent
        side="right"
        size="5xl"
        className="overflow-y-auto bg-background p-6"
        overlay="transparent"
      >
        {threadId && (
          <ThreadContent
            threadId={threadId}
            showReplyButton={supportsViewerReplies && showReplyButton}
            autoOpenReplyForMessageId={
              supportsViewerReplies
                ? (autoOpenReplyForMessageId ?? undefined)
                : undefined
            }
            autoOpenForwardForMessageId={
              supportsViewerReplies
                ? (autoOpenForwardForMessageId ?? undefined)
                : undefined
            }
          />
        )}
      </SheetContent>
    </Sheet>
  );
}

export function ThreadContent({
  threadId,
  showReplyButton,
  autoOpenReplyForMessageId,
  autoOpenForwardForMessageId,
  topRightComponent,
  onSendSuccess,
}: {
  threadId: string;
  showReplyButton: boolean;
  autoOpenReplyForMessageId?: string;
  autoOpenForwardForMessageId?: string;
  topRightComponent?: React.ReactNode;
  onSendSuccess?: (messageId: string, threadId: string) => void;
}) {
  const { data, isLoading, error, mutate, localAvailability } = useThread({
    id: threadId,
  });

  return (
    <ErrorBoundary extra={{ component: "ThreadContent", threadId }}>
      <LoadingContent loading={isLoading} error={error}>
        {data && (
          <EmailThread
            partialRevision={localAvailability?.partialRevision}
            key={data.thread.id}
            messages={data.thread.messages}
            refetch={mutate}
            showReplyButton={showReplyButton}
            autoOpenReplyForMessageId={autoOpenReplyForMessageId}
            autoOpenForwardForMessageId={autoOpenForwardForMessageId}
            topRightComponent={topRightComponent}
            onSendSuccess={onSendSuccess}
            withHeader
          />
        )}
      </LoadingContent>
    </ErrorBoundary>
  );
}

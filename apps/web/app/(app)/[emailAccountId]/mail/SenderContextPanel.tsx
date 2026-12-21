"use client";

import { useCallback } from "react";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  Building2Icon,
  ExternalLinkIcon,
  MessagesSquareIcon,
  type LucideIcon,
  SparklesIcon,
  UsersIcon,
  WalletCardsIcon,
  XIcon,
} from "lucide-react";
import { parseAsString, useQueryStates } from "nuqs";
import { usePublicContactContext } from "@/app/(app)/[emailAccountId]/mail/use-public-contact-context";
import { useSenderRecentConversations } from "@/app/(app)/[emailAccountId]/mail/use-sender-recent-conversations";
import { LoadingContent } from "@/components/LoadingContent";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet";
import type { PublicContactContextUnavailableReason } from "@/utils/ai/public-contact-context";
import type { PublicContactContext } from "@/utils/ai/public-contact-context-schema";
import { getSWRFetchErrorMessage } from "@/providers/swr-error";
import { useAccount } from "@/providers/EmailAccountProvider";
import { formatShortDate } from "@/utils/date";

type SenderContextPanelProps = {
  messageId: string;
  /** The conversation being read, left out of Recent conversations. */
  threadId?: string;
  senderName: string;
  senderEmail: string;
  /**
   * `inline` sits beside the reader as a pane. `sheet` slides over it, for
   * viewports too narrow to give up a column.
   */
  variant: "inline" | "sheet";
  onClose: () => void;
};

/** Who a sender is, from public sources: role, company, and where that came from. */
export function SenderContextPanel({
  messageId,
  threadId,
  senderName,
  senderEmail,
  variant,
  onClose,
}: SenderContextPanelProps) {
  const { t } = useLingui();
  const { data, isLoading, isValidating, error, mutate } =
    usePublicContactContext({
      messageId,
      enabled: true,
    });
  // A retry keeps the last error until it settles, so don't leave it up
  // meanwhile.
  const isRetryingAfterError = Boolean(error) && isValidating;
  const isResearching =
    isLoading ||
    isRetryingAfterError ||
    (data?.status === "unavailable" && data.reason === "research_in_progress");
  // Focus as soon as the inline pane mounts, including when resizing from
  // the sheet, so an immediate Escape is handled by the pane.
  const inlineRef = useCallback((element: HTMLElement | null) => {
    element?.focus();
  }, []);

  const body = (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
      <LoadingContent
        error={isRetryingAfterError ? undefined : error}
        errorComponent={<ContextError error={error} onRetry={() => mutate()} />}
        loading={isResearching}
        loadingComponent={<ContextSkeleton />}
      >
        {data?.status === "found" ? (
          <PublicContext context={data.context} />
        ) : (
          <ContextUnavailable
            onRetry={() => mutate()}
            reason={data?.reason}
            retrying={isValidating}
          />
        )}
      </LoadingContent>
      <RecentConversations
        excludeThreadId={threadId}
        senderEmail={senderEmail}
      />
    </div>
  );

  const identity = (
    <div className="flex min-w-0 flex-1 items-center gap-3 text-left">
      <Avatar className="size-10 border border-border">
        <AvatarFallback className="font-title font-medium text-sm">
          {getInitials(senderName || senderEmail)}
        </AvatarFallback>
      </Avatar>
      <div className="min-w-0">
        <div className="truncate font-title font-medium text-base text-foreground">
          {senderName}
        </div>
        <div className="truncate text-muted-foreground text-sm">
          {senderEmail}
        </div>
      </div>
    </div>
  );

  if (variant === "sheet") {
    return (
      <Sheet onOpenChange={(open) => !open && onClose()} open>
        <SheetContent className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-md">
          <SheetTitle className="sr-only">{senderName}</SheetTitle>
          <SheetDescription className="sr-only">{senderEmail}</SheetDescription>
          <div className="border-border border-b px-5 py-4 pr-12">
            {identity}
          </div>
          {body}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <aside
      aria-label={t`Sender profile`}
      className="flex w-80 shrink-0 flex-col border-border border-l bg-card outline-none"
      data-testid="sender-context-panel"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // Stopped here so the mail shell's Escape shortcut, which listens on
        // the document, doesn't also close the whole reader.
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      ref={inlineRef}
      tabIndex={-1}
    >
      <div className="flex items-start gap-2 border-border border-b px-5 py-4">
        {identity}
        <Button
          aria-label={t`Close sender profile`}
          className="-mr-2 -mt-1"
          onClick={onClose}
          size="iconXs"
          type="button"
          variant="ghostMuted"
        >
          <XIcon className="size-4" />
        </Button>
      </div>
      {body}
    </aside>
  );
}

function PublicContext({ context }: { context: PublicContactContext }) {
  return (
    <div className="space-y-6">
      {context.role || context.confidence === "low" ? (
        <section>
          <div className="flex flex-wrap items-center gap-2">
            {context.role ? (
              <div className="font-medium text-foreground text-sm">
                {context.role}
              </div>
            ) : null}
            {context.confidence === "low" ? (
              <Badge className="font-normal" variant="outline">
                <Trans>Possible match</Trans>
              </Badge>
            ) : null}
          </div>
        </section>
      ) : null}

      {context.company ? <CompanyContext company={context.company} /> : null}

      <section className="border-border border-t pt-5">
        <h3 className="font-medium text-foreground text-xs uppercase tracking-wide">
          <Trans>Public sources</Trans>
        </h3>
        <div className="mt-3 space-y-2">
          {context.sources.map((source, index) => (
            <a
              className="flex items-start gap-2 rounded-md px-2 py-1.5 text-muted-foreground text-sm transition-colors hover:bg-muted hover:text-foreground"
              href={source}
              key={`${source}-${index}`}
              rel="noreferrer"
              target="_blank"
            >
              <ExternalLinkIcon className="mt-0.5 size-3.5 shrink-0" />
              <span className="line-clamp-2">{getSourceLabel(source)}</span>
            </a>
          ))}
        </div>
      </section>
    </div>
  );
}

/** Superhuman's contact pane lists the latest conversations with the sender. */
function RecentConversations({
  senderEmail,
  excludeThreadId,
}: {
  senderEmail: string;
  excludeThreadId?: string;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const { conversations, isLoading, error } = useSenderRecentConversations({
    senderEmail,
    excludeThreadId,
  });
  const [openThread, setOpenThread] = useQueryStates({
    "thread-id": parseAsString,
    "thread-account-id": parseAsString,
  });

  return (
    <section className="mt-6 border-border border-t pt-5">
      <h3 className="font-medium text-foreground text-xs uppercase tracking-wide">
        <Trans>Recent conversations</Trans>
      </h3>
      <div className="mt-3">
        {isLoading && !conversations.length ? (
          <div className="space-y-2">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : conversations.length ? (
          <ul className="space-y-1">
            {conversations.map((conversation) => (
              <li key={conversation.threadId}>
                <button
                  className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted"
                  onClick={() =>
                    setOpenThread(
                      {
                        "thread-id": conversation.threadId,
                        // In All accounts the open conversation names its
                        // account; this sender's mail is in this one.
                        "thread-account-id": openThread["thread-account-id"]
                          ? emailAccountId
                          : null,
                      },
                      { history: "push" },
                    )
                  }
                  type="button"
                >
                  <MessagesSquareIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate text-foreground text-sm">
                        {conversation.subject?.trim() || t`(no subject)`}
                      </span>
                      {conversation.date ? (
                        <span className="shrink-0 text-muted-foreground text-xs">
                          {formatShortDate(conversation.date, {
                            lowercase: true,
                            locale: i18n.locale,
                          })}
                        </span>
                      ) : null}
                    </span>
                    {conversation.snippet ? (
                      <span className="line-clamp-1 text-muted-foreground text-xs">
                        {conversation.snippet}
                      </span>
                    ) : null}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-2 text-muted-foreground text-xs">
            {error ? (
              <Trans>Couldn't load conversations with this sender.</Trans>
            ) : (
              <Trans>No other conversations with this sender.</Trans>
            )}
          </p>
        )}
      </div>
    </section>
  );
}

function CompanyContext({
  company,
}: {
  company: NonNullable<PublicContactContext["company"]>;
}) {
  const { t } = useLingui();
  return (
    <section className="rounded-lg border border-border bg-muted/30 p-4">
      <div className="flex items-start gap-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border bg-card">
          <Building2Icon className="size-4 text-muted-foreground" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate font-title font-medium text-foreground">
              {company.name}
            </h3>
            {company.website ? (
              <a
                aria-label={t`Visit ${company.name}`}
                className="text-muted-foreground hover:text-foreground"
                href={company.website}
                rel="noreferrer"
                target="_blank"
              >
                <ExternalLinkIcon className="size-3.5" />
              </a>
            ) : null}
          </div>
          {company.industry ? (
            <div className="mt-0.5 text-muted-foreground text-xs">
              {company.industry}
            </div>
          ) : null}
        </div>
      </div>

      {company.description ? (
        <p className="mt-3 text-muted-foreground text-sm leading-5">
          {company.description}
        </p>
      ) : null}

      <div className="mt-4 grid gap-2 text-xs">
        {company.employeeCount ? (
          <CompanyFact icon={UsersIcon} value={company.employeeCount} />
        ) : null}
        {company.funding ? (
          <CompanyFact icon={WalletCardsIcon} value={company.funding} />
        ) : null}
      </div>
    </section>
  );
}

function CompanyFact({
  icon: Icon,
  value,
}: {
  icon: LucideIcon;
  value: string;
}) {
  return (
    <div className="flex items-center gap-2 text-muted-foreground">
      <Icon className="size-3.5 shrink-0" />
      <span>{value}</span>
    </div>
  );
}

function ContextUnavailable({
  reason,
  retrying,
  onRetry,
}: {
  reason?: PublicContactContextUnavailableReason;
  retrying: boolean;
  onRetry: () => void;
}) {
  const { i18n } = useLingui();
  const message = i18n._(getUnavailableMessage(reason));

  return (
    <div className="flex min-h-64 flex-col items-center justify-center text-center">
      <div className="flex size-10 items-center justify-center rounded-full bg-muted">
        <SparklesIcon className="size-4 text-muted-foreground" />
      </div>
      <div className="mt-3 font-medium text-foreground text-sm">
        <Trans>No public context</Trans>
      </div>
      <p className="mt-1 max-w-64 text-muted-foreground text-xs leading-5">
        {message}
      </p>
      {reason === "research_failed" && (
        <Button
          className="mt-3"
          loading={retrying}
          onClick={onRetry}
          size="sm"
          variant="outline"
        >
          <Trans>Try again</Trans>
        </Button>
      )}
    </div>
  );
}

function ContextError({
  error,
  onRetry,
}: {
  error?: { info?: Record<string, unknown> };
  onRetry: () => void;
}) {
  return (
    <div className="flex min-h-64 flex-col items-center justify-center text-center">
      <div className="font-medium text-foreground text-sm">
        <Trans>Couldn't load public context</Trans>
      </div>
      <p className="mt-1 max-w-64 text-muted-foreground text-xs leading-5">
        {getSWRFetchErrorMessage(error?.info)}
      </p>
      <Button className="mt-3" onClick={onRetry} size="sm" variant="outline">
        <Trans>Try again</Trans>
      </Button>
    </div>
  );
}

function ContextSkeleton() {
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Skeleton className="h-4 w-36" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-5/6" />
      </div>
      <Skeleton className="h-48 w-full rounded-lg" />
      <div className="space-y-3">
        <Skeleton className="h-3 w-24" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-4/5" />
      </div>
    </div>
  );
}

function getInitials(value: string) {
  const words = value.trim().split(/\s+/).filter(Boolean);
  return words
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase())
    .join("");
}

function getUnavailableMessage(reason?: PublicContactContextUnavailableReason) {
  switch (reason) {
    case "personal_email":
      return msg`Public profiles are not researched for personal email addresses.`;
    case "search_unavailable":
      return msg`Web search is not configured for this account.`;
    case "research_failed":
      return msg`Couldn't research this sender right now.`;
    case "cache_unavailable":
      return msg`Public context is temporarily unavailable. Try again shortly.`;
    default:
      return msg`No confident public professional profile was found.`;
  }
}

function getSourceLabel(url: string) {
  return new URL(url).hostname.replace(/^www\./, "");
}

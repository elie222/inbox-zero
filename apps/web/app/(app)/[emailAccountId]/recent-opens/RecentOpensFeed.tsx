"use client";

import Link from "next/link";
import useSWR from "swr";
import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { EyeIcon } from "lucide-react";
import type { GetRecentOpensResponse } from "@/app/api/user/sent-message-opens/recent/route";
import { SentMessageOpenTrackingSetting } from "@/app/(app)/[emailAccountId]/settings/SentMessageOpenTrackingSetting";
import { LoadingContent } from "@/components/LoadingContent";
import { ItemCard } from "@/components/ui/item";
import { Skeleton } from "@/components/ui/skeleton";
import { useAccount } from "@/providers/EmailAccountProvider";
import { formatShortDate } from "@/utils/date";
import { prefixPath } from "@/utils/path";
import type { RecentOpen } from "@/utils/email/sent-message-open/recent-opens";
import {
  recentOpenThreadPath,
  summarizeRecipients,
} from "./recent-opens-format";

export const RECENT_OPENS_KEY = "/api/user/sent-message-opens/recent";

/**
 * Superhuman's Recent Opens: the sent messages opened most recently, who they
 * went to, when they were first and last opened, and how often. Each row
 * opens its conversation. Shown only while read statuses are on.
 */
export function RecentOpensFeed() {
  const { emailAccountId } = useAccount();
  const { data, isLoading, error, mutate } = useSWR<GetRecentOpensResponse>(
    RECENT_OPENS_KEY,
    { revalidateOnFocus: true },
  );

  return (
    <LoadingContent
      error={error}
      loading={isLoading}
      loadingComponent={<FeedSkeleton />}
    >
      {data && !data.readStatusEnabled ? (
        <div className="space-y-3">
          <p className="text-muted-foreground text-sm">
            <Trans>
              Read statuses are off, so opens of the emails you send are not
              recorded. Turn them on to see who opens your emails.
            </Trans>
          </p>
          <ItemCard>
            <SentMessageOpenTrackingSetting
              emailAccountId={emailAccountId}
              onChange={() => mutate()}
            />
          </ItemCard>
        </div>
      ) : data?.opens.length ? (
        <div className="space-y-2">
          <ul className="divide-y divide-border rounded-lg border border-border">
            {data.opens.map((open) => (
              <RecentOpenRow
                emailAccountId={emailAccountId}
                key={open.messageId}
                open={open}
              />
            ))}
          </ul>
          <p className="text-muted-foreground text-xs">
            <Trans>
              Some mail apps load images through a proxy, which can count as an
              open or hide one.
            </Trans>
          </p>
        </div>
      ) : data ? (
        <div className="flex flex-col items-center gap-2 py-16 text-center text-muted-foreground text-sm">
          <EyeIcon className="size-5" />
          <Trans>No opens yet. Opens of emails you send appear here.</Trans>
        </div>
      ) : null}
    </LoadingContent>
  );
}

function RecentOpenRow({
  open,
  emailAccountId,
}: {
  open: RecentOpen;
  emailAccountId: string;
}) {
  const { t, i18n } = useLingui();
  const { names, more } = summarizeRecipients(open.recipients);
  const who = names.length
    ? more
      ? t`${names.join(", ")} and ${more} more`
      : names.join(", ")
    : t`Unknown recipients`;
  const subject = open.subject?.trim() || t`(no subject)`;
  const lastOpened = open.lastOpenedAt
    ? formatShortDate(new Date(open.lastOpenedAt), { locale: i18n.locale })
    : "";
  const firstOpened = open.firstOpenedAt
    ? formatShortDate(new Date(open.firstOpenedAt), { locale: i18n.locale })
    : "";
  const count = open.openCount;
  const opens = t`${plural(count, { one: "Opened once", other: "Opened # times" })}`;

  const body = (
    <div className="flex items-center gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="truncate font-medium text-foreground text-sm">
          {who}
        </div>
        <div className="truncate text-muted-foreground text-sm">{subject}</div>
      </div>
      <div className="shrink-0 text-right text-xs">
        <div className="text-foreground">{lastOpened}</div>
        <div className="text-muted-foreground">
          {opens}
          {firstOpened && count > 1 ? ` · ${t`first ${firstOpened}`}` : ""}
        </div>
      </div>
    </div>
  );

  return (
    <li>
      {open.threadId ? (
        <Link
          className="block transition-colors hover:bg-muted/50"
          href={prefixPath(emailAccountId, recentOpenThreadPath(open.threadId))}
        >
          {body}
        </Link>
      ) : (
        body
      )}
    </li>
  );
}

function FeedSkeleton() {
  return (
    <div className="space-y-2">
      <Skeleton className="h-14 w-full" />
      <Skeleton className="h-14 w-full" />
      <Skeleton className="h-14 w-full" />
    </div>
  );
}

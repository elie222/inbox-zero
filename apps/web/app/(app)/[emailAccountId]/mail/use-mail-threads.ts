"use client";

import { useMemo } from "react";
import type { MailPredicate } from "@inboxzero/mail-core/queries";
import { useEngineMailThreads } from "@/app/(app)/[emailAccountId]/mail/use-engine-mail-threads";
import { useHiddenDraftMessageIds } from "@/hooks/useHiddenDraftMessageIds";
import {
  threadsQueryToPredicate,
  withoutHiddenDrafts,
  withPredicateClauses,
} from "@/utils/mail-engine/threads-query";
import type { ThreadsQuery } from "@/utils/threads/validation";

export function useMailThreads({
  emailAccountId,
  query,
  filterClauses,
  enabled = true,
}: {
  emailAccountId: string;
  query: ThreadsQuery;
  /** Conditions only the local engine can answer, ANDed with the query. */
  filterClauses?: MailPredicate[];
  enabled?: boolean;
}) {
  const hiddenDraftMessageIds = useHiddenDraftMessageIds(emailAccountId);
  const predicate = useMemo<MailPredicate | undefined>(() => {
    // A conversation stays in Drafts only through drafts that aren't hidden.
    const hidesDrafts =
      query.type === "draft" && hiddenDraftMessageIds.length > 0;
    if (!hidesDrafts && !filterClauses?.length) return;
    const base = threadsQueryToPredicate(query);
    return withPredicateClauses(
      hidesDrafts ? withoutHiddenDrafts(base, hiddenDraftMessageIds) : base,
      filterClauses ?? [],
    );
  }, [query, hiddenDraftMessageIds, filterClauses]);
  return useEngineMailThreads({
    emailAccountId,
    query,
    predicate,
    enabled,
  });
}

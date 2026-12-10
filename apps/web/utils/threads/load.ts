import type { EmailProvider } from "@/utils/email/types";
import { isIgnoredSender } from "@/utils/filter-ignored-senders";
import { isDefined } from "@/utils/types";
import prisma from "@/utils/prisma";
import { fetchThreadsPage } from "@/utils/threads/fetch-page";
import type { ThreadsQuery } from "@/utils/threads/validation";

const executedRulePlanSelect = {
  id: true,
  messageId: true,
  threadId: true,
  rule: true,
  actionItems: {
    include: {
      messagingChannel: {
        select: {
          provider: true,
        },
      },
    },
  },
  status: true,
  reason: true,
  createdAt: true,
} as const;

export async function loadThreads({
  query,
  emailAccountId,
  emailProvider,
  messageFormat,
}: {
  query: ThreadsQuery;
  emailAccountId: string;
  emailProvider: EmailProvider;
  messageFormat: "full" | "metadata";
}) {
  const maxResults = query.limit || 50;
  const pageToken = query.nextPageToken || undefined;
  const { threads, nextPageToken } = await fetchThreadsPage({
    emailAccountId,
    query,
    emailProvider,
    maxResults,
    pageToken,
    messageFormat,
  });

  const threadIds = threads.map((thread) => thread.id);
  const executedRules = threadIds.length
    ? await prisma.executedRule.findMany({
        where: {
          emailAccountId,
          threadId: { in: threadIds },
        },
        select: executedRulePlanSelect,
        // The aggregation below keeps the first execution of each rule per message.
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      })
    : [];

  const executedRulesByThreadId = new Map<
    string,
    (typeof executedRules)[number][]
  >();
  for (const executedRule of executedRules) {
    if (!executedRule.threadId) continue;
    const threadExecutions =
      executedRulesByThreadId.get(executedRule.threadId) ?? [];
    threadExecutions.push(executedRule);
    executedRulesByThreadId.set(executedRule.threadId, threadExecutions);
  }

  const threadsWithPlans = threads.map((thread) => {
    const plans = aggregateThreadPlans(
      executedRulesByThreadId.get(thread.id) ?? [],
    );
    const messageIds = thread.messages.map((message) => message.id);
    const messages = thread.messages.filter((message) => {
      if (!message.headers?.from) return true;
      return !isIgnoredSender(message.headers.from);
    });
    const participantMessages = thread.participantMessages?.filter(
      (message) => !isIgnoredSender(message.headers.from),
    );
    if (!messages.length) return;

    return {
      id: thread.id,
      messageIds,
      messages,
      participantMessages,
      snippet: thread.snippet,
      plan: plans.at(0),
      plans,
    };
  });

  return {
    threads: threadsWithPlans.filter(isDefined),
    nextPageToken,
  };
}

export type LoadedThreads = Awaited<ReturnType<typeof loadThreads>>;

export function toListThreads({ threads, nextPageToken }: LoadedThreads) {
  return {
    threads: threads.map((thread) => ({
      id: thread.id,
      messageIds: thread.messageIds,
      participantMessages: thread.participantMessages,
      snippet: thread.snippet,
      plan: thread.plan,
      plans: thread.plans,
      messages: thread.messages.map((message) => ({
        id: message.id,
        threadId: message.threadId,
        snippet: message.snippet,
        subject: message.subject,
        date: message.date,
        internalDate: message.internalDate,
        labelIds: message.labelIds,
        parentFolderId: message.parentFolderId,
        hasAttachment: message.hasAttachment,
        headers: message.headers,
      })),
    })),
    nextPageToken,
  };
}

export type ThreadListItem = ReturnType<
  typeof toListThreads
>["threads"][number];

export async function loadThreadPlans({
  emailAccountId,
  threadId,
}: {
  emailAccountId: string;
  threadId: string;
}) {
  const executedRules = await prisma.executedRule.findMany({
    where: { emailAccountId, threadId },
    select: executedRulePlanSelect,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  return aggregateThreadPlans(executedRules);
}

function aggregateThreadPlans<
  T extends {
    id: string;
    messageId: string;
    createdAt: Date;
    rule: { id: string } | null;
  },
>(executedRules: T[]): Omit<T, "createdAt">[] {
  const latestByRule = new Map<string, Omit<T, "createdAt">>();

  for (const executedRule of executedRules) {
    const key = JSON.stringify([
      executedRule.messageId,
      executedRule.rule?.id ?? executedRule.id,
    ]);
    if (latestByRule.has(key)) continue;
    const { createdAt: _createdAt, ...plan } = executedRule;
    latestByRule.set(key, plan);
  }

  return [...latestByRule.values()];
}

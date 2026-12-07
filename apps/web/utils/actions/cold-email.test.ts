import { Prisma } from "@/generated/prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import type { ThreadsQuery } from "@/utils/threads/validation";

const { createEmailProviderMock } = vi.hoisted(() => ({
  createEmailProviderMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: "user-1", email: "user@example.com" },
  })),
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: createEmailProviderMock,
}));

import { markNotColdEmailAction } from "@/utils/actions/cold-email";

const SENDER = "cold@example.com";
const SENDER_ID = "flagged-sender-id";
const OTHER_SENDER = "other@example.com";
const COLD_LABEL_ID = "Label_cold";
const flaggedSender = {
  id: SENDER_ID,
  groupId: "cold-senders-group",
  type: "FROM" as const,
  value: SENDER,
  exclude: false,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  reason: null,
  threadId: null,
  messageId: null,
  source: null,
};

describe("markNotColdEmailAction", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    prisma.emailAccount.findUnique.mockResolvedValue({
      email: "user@example.com",
      account: { userId: "user-1", provider: "google" },
    } as any);
    prisma.rule.findUnique.mockResolvedValue({
      id: "cold-rule",
      enabled: true,
      instructions: null,
      groupId: "cold-senders-group",
      actions: [{ type: "LABEL", label: "Cold Email", labelId: COLD_LABEL_ID }],
    } as any);
    prisma.groupItem.findUnique.mockResolvedValue(flaggedSender);
    prisma.groupItem.update.mockResolvedValue({
      id: "cold-senders-group",
    } as never);
  });

  it("rejects sender IDs that are not flagged for this account", async () => {
    prisma.groupItem.findUnique.mockResolvedValue(null);

    const result = await markNotColdEmailAction("account-1", {
      senderId: "unrecognized-sender-id",
    });

    expect(result?.serverError).toBe("Cold email sender not found");
    expect(prisma.groupItem.findUnique).toHaveBeenCalledWith({
      where: {
        id: "unrecognized-sender-id",
        groupId: "cold-senders-group",
        type: "FROM",
        group: { emailAccountId: "account-1", rule: { id: "cold-rule" } },
      },
      select: { value: true },
    });
    expect(prisma.groupItem.update).not.toHaveBeenCalled();
    expect(createEmailProviderMock).not.toHaveBeenCalled();
  });

  it("leaves the sender flagged when mailbox cleanup fails so it can be retried", async () => {
    const mailbox = new FakeMailbox(
      makeThreads("archived", 1, { inInbox: false, labels: [COLD_LABEL_ID] }),
    );
    createEmailProviderMock.mockResolvedValue(mailbox.provider);
    mailbox.provider.getThreadsWithQuery.mockRejectedValueOnce(
      new Error("Mailbox temporarily unavailable"),
    );
    const first = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });
    expect(first?.serverError).toBeDefined();
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toEqual(["archived-0"]);
    expect(prisma.groupItem.update).not.toHaveBeenCalled();

    const retry = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });
    expect(retry?.serverError).toBeUndefined();
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toEqual([]);
    expect(prisma.groupItem.update).toHaveBeenCalledTimes(1);
  });

  it("removes the Cold Email label from archived threads beyond the first page", async () => {
    const mailbox = new FakeMailbox([
      ...makeThreads("inbox", 20, { inInbox: true, labels: [COLD_LABEL_ID] }),
      ...makeThreads("archived", 230, {
        inInbox: false,
        labels: [COLD_LABEL_ID],
      }),
      ...makeThreads("unlabeled", 5, { inInbox: false, labels: [] }),
      ...makeThreads("other-sender", 3, {
        inInbox: false,
        labels: [COLD_LABEL_ID],
        from: OTHER_SENDER,
      }),
    ]);
    createEmailProviderMock.mockResolvedValue(mailbox.provider);

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeUndefined();
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toEqual([
      "other-sender-0",
      "other-sender-1",
      "other-sender-2",
    ]);
    expect(prisma.groupItem.update).toHaveBeenCalledWith({
      where: {
        id: SENDER_ID,
        groupId: "cold-senders-group",
        type: "FROM",
        value: { in: [SENDER, SENDER] },
        group: { emailAccountId: "account-1", rule: { id: "cold-rule" } },
      },
      data: { value: SENDER, exclude: true, source: "USER" },
      select: { id: true },
    });
  });

  it("leaves unrelated Gmail search hits labeled", async () => {
    const mailbox = new FakeMailbox(
      [
        ...makeThreads("matching", 1, {
          inInbox: false,
          labels: [COLD_LABEL_ID],
        }),
        ...makeThreads("unrelated", 1, {
          from: OTHER_SENDER,
          inInbox: false,
          labels: [COLD_LABEL_ID],
        }),
      ],
      { ignoreSenderFilter: true },
    );
    createEmailProviderMock.mockResolvedValue(mailbox.provider);

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeUndefined();
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toEqual(["unrelated-0"]);
  });

  it("looks past unrelated Gmail hits within the page limit", async () => {
    const mailbox = new FakeMailbox(
      [
        ...makeThreads("unrelated", 600, {
          from: OTHER_SENDER,
          inInbox: false,
          labels: [COLD_LABEL_ID],
        }),
        ...makeThreads("matching", 500, {
          inInbox: false,
          labels: [COLD_LABEL_ID],
        }),
      ],
      { ignoreSenderFilter: true },
    );
    createEmailProviderMock.mockResolvedValue(mailbox.provider);

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeUndefined();
    expect(mailbox.provider.getThreadsWithQuery).toHaveBeenCalledTimes(10);
    expect(mailbox.provider.removeThreadLabels).toHaveBeenCalledTimes(400);
    const remaining = mailbox.threadIdsWithLabel(COLD_LABEL_ID);
    expect(remaining.filter((id) => id.startsWith("unrelated-"))).toHaveLength(
      600,
    );
    expect(remaining.filter((id) => id.startsWith("matching-"))).toHaveLength(
      100,
    );
  });

  it("bounds Gmail requests when the provider returns empty pages with a token", async () => {
    const mailbox = new FakeMailbox([]);
    mailbox.provider.getThreadsWithQuery.mockResolvedValue({
      threads: [],
      nextPageToken: "next",
    });
    createEmailProviderMock.mockResolvedValue(mailbox.provider);

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeUndefined();
    expect(mailbox.provider.getThreadsWithQuery).toHaveBeenCalledTimes(10);
    expect(mailbox.provider.removeThreadLabels).not.toHaveBeenCalled();
  });

  it("caps each request and lets a repeat request remove remaining labels", async () => {
    const mailbox = new FakeMailbox(
      makeThreads("archived", 700, { inInbox: false, labels: [COLD_LABEL_ID] }),
    );
    createEmailProviderMock.mockResolvedValue(mailbox.provider);

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeUndefined();
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toHaveLength(200);

    prisma.groupItem.findUnique.mockResolvedValue({
      ...flaggedSender,
      exclude: true,
      source: "USER",
    });

    const retry = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(retry?.serverError).toBeUndefined();
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toEqual([]);
  });

  it("keeps unlabeling remaining threads when one removal fails", async () => {
    const mailbox = new FakeMailbox(
      makeThreads("archived", 25, { inInbox: false, labels: [COLD_LABEL_ID] }),
      { failingThreadIds: ["archived-0"] },
    );
    createEmailProviderMock.mockResolvedValue(mailbox.provider);

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeDefined();
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toEqual(["archived-0"]);
    expect(prisma.groupItem.update).not.toHaveBeenCalled();
  });

  it("finishes cleanup after a webhook has learned an exclusion", async () => {
    const mailbox = new FakeMailbox(
      makeThreads("archived", 1, { inInbox: false, labels: [COLD_LABEL_ID] }),
    );
    createEmailProviderMock.mockResolvedValue(mailbox.provider);
    prisma.groupItem.findUnique.mockResolvedValue({
      ...flaggedSender,
      exclude: true,
      source: "LABEL_REMOVED",
    });

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeUndefined();
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toEqual([]);
    expect(prisma.groupItem.update).toHaveBeenCalledTimes(1);
  });

  it("leaves the sender flagged when the mailbox label lookup fails", async () => {
    const mailbox = new FakeMailbox([]);
    createEmailProviderMock.mockResolvedValue(mailbox.provider);
    mailbox.provider.getLabelById.mockRejectedValueOnce(
      new Error("Mailbox temporarily unavailable"),
    );

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeDefined();
    expect(mailbox.provider.getLabelById).toHaveBeenCalledWith(COLD_LABEL_ID, {
      throwOnError: true,
    });
    expect(prisma.groupItem.update).not.toHaveBeenCalled();
  });

  it("reports a conflict when the sender or rule disappears during cleanup", async () => {
    const mailbox = new FakeMailbox([]);
    createEmailProviderMock.mockResolvedValue(mailbox.provider);
    prisma.groupItem.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Record not found", {
        code: "P2025",
        clientVersion: "test",
      }),
    );

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBe("Cold email sender no longer exists");
  });

  it("normalizes a legacy sender in place so its summary link still works", async () => {
    const legacySender = "Cold@Example.com";
    const mailbox = new FakeMailbox(
      makeThreads("archived", 1, { inInbox: false, labels: [COLD_LABEL_ID] }),
    );
    createEmailProviderMock.mockResolvedValue(mailbox.provider);
    prisma.groupItem.findUnique.mockResolvedValue({
      ...flaggedSender,
      value: legacySender,
      exclude: true,
    });

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeUndefined();
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toEqual([]);
    expect(prisma.groupItem.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: SENDER_ID,
          value: { in: [legacySender, SENDER] },
        }),
        data: { value: SENDER, exclude: true, source: "USER" },
      }),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("keeps a legacy summary link usable through a duplicate merge and another batch", async () => {
    const legacySender = "Cold@Example.com";
    const mailbox = new FakeMailbox(
      makeThreads("archived", 700, { inInbox: false, labels: [COLD_LABEL_ID] }),
    );
    createEmailProviderMock.mockResolvedValue(mailbox.provider);
    prisma.groupItem.findUnique.mockResolvedValueOnce({
      ...flaggedSender,
      value: legacySender,
    });
    prisma.groupItem.update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Duplicate sender", {
        code: "P2002",
        clientVersion: "test",
        meta: { target: ["groupId", "type", "value"] },
      }),
    );

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeUndefined();
    expect(prisma.groupItem.deleteMany).toHaveBeenCalledWith({
      where: {
        groupId: "cold-senders-group",
        type: "FROM",
        value: SENDER,
        id: { not: SENDER_ID },
        group: {
          emailAccountId: "account-1",
          rule: { id: "cold-rule" },
          items: { some: { id: SENDER_ID, type: "FROM", value: legacySender } },
        },
      },
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.groupItem.update).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: expect.objectContaining({ id: SENDER_ID }),
        data: { value: SENDER, exclude: true, source: "USER" },
      }),
    );
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toHaveLength(200);

    const retry = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(retry?.serverError).toBeUndefined();
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toEqual([]);
  });

  it("cleans up and excludes an address with an exclamation mark", async () => {
    const sender = "billing!alerts@example.com";
    const mailbox = new FakeMailbox([
      ...makeThreads("bracketed", 1, {
        from: sender,
        fromHeader: `Billing <${sender}> (Alerts)`,
        inInbox: false,
        labels: [COLD_LABEL_ID],
      }),
      ...makeThreads("bare", 1, {
        from: sender,
        fromHeader: `${sender} (Billing)`,
        inInbox: false,
        labels: [COLD_LABEL_ID],
      }),
      ...makeThreads("multiple-senders", 1, {
        from: sender,
        fromHeader: `Support <support@example.com>, Billing <${sender}>`,
        inInbox: false,
        labels: [COLD_LABEL_ID],
      }),
      ...makeThreads("unquoted-display-name", 1, {
        from: sender,
        fromHeader: `Acme, Inc. <${sender}>`,
        inInbox: false,
        labels: [COLD_LABEL_ID],
      }),
      ...makeThreads("missing-header", 1, {
        from: sender,
        fromHeader: "",
        inInbox: false,
        labels: [COLD_LABEL_ID],
      }),
    ]);
    createEmailProviderMock.mockResolvedValue(mailbox.provider);
    prisma.groupItem.findUnique.mockResolvedValue({
      ...flaggedSender,
      value: sender,
    });

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeUndefined();
    expect(mailbox.threadIdsWithLabel(COLD_LABEL_ID)).toEqual([
      "missing-header-0",
    ]);
    expect(prisma.groupItem.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { value: sender, exclude: true, source: "USER" },
      }),
    );
  });

  it.each([
    "Invalid sender",
    "{billing}@example.com",
    ".alice@example.com",
    "alice..ops@example.com",
    "alice.@example.com",
  ])("rejects unsafe sender value %s before searching the mailbox", async (value) => {
    prisma.groupItem.findUnique.mockResolvedValue({
      ...flaggedSender,
      value,
    });

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBe(
      "Cold email sender has an invalid address",
    );
    expect(createEmailProviderMock).not.toHaveBeenCalled();
    expect(prisma.groupItem.update).not.toHaveBeenCalled();
  });

  it("skips cleanup when the rule's label no longer exists in the mailbox", async () => {
    const mailbox = new FakeMailbox(
      makeThreads("archived", 5, { inInbox: false, labels: [] }),
      { existingLabelIds: [] },
    );
    createEmailProviderMock.mockResolvedValue(mailbox.provider);

    const result = await markNotColdEmailAction("account-1", {
      senderId: SENDER_ID,
    });

    expect(result?.serverError).toBeUndefined();
    expect(mailbox.provider.getThreadsWithQuery).not.toHaveBeenCalled();
    expect(mailbox.provider.removeThreadLabels).not.toHaveBeenCalled();
    expect(prisma.groupItem.update).toHaveBeenCalled();
  });
});

type FakeThread = {
  id: string;
  from: string;
  fromHeader?: string;
  inInbox: boolean;
  labels: Set<string>;
};

class FakeMailbox {
  private readonly threads: FakeThread[];
  private readonly existingLabelIds: Set<string>;
  private readonly failingThreadIds: Set<string>;
  private readonly ignoreSenderFilter: boolean;

  constructor(
    threads: FakeThread[],
    {
      existingLabelIds = [COLD_LABEL_ID],
      failingThreadIds = [],
      ignoreSenderFilter = false,
    }: {
      existingLabelIds?: string[];
      failingThreadIds?: string[];
      ignoreSenderFilter?: boolean;
    } = {},
  ) {
    this.threads = threads;
    this.existingLabelIds = new Set(existingLabelIds);
    this.failingThreadIds = new Set(failingThreadIds);
    this.ignoreSenderFilter = ignoreSenderFilter;
  }

  threadIdsWithLabel(labelId: string) {
    return this.threads
      .filter((thread) => thread.labels.has(labelId))
      .map((thread) => thread.id);
  }

  // Mirrors provider semantics: no type/label means inbox only on Gmail, and
  // Outlook drops a label filter it can't resolve.
  readonly provider = {
    name: "google",
    getLabelById: vi.fn(
      async (labelId: string, _options?: { throwOnError?: boolean }) =>
        this.existingLabelIds.has(labelId)
          ? { id: labelId, name: "Cold Email", type: "user" }
          : null,
    ),
    getThreadsWithQuery: vi.fn(
      async ({
        query,
        maxResults = 50,
        pageToken,
      }: {
        query?: ThreadsQuery;
        maxResults?: number;
        pageToken?: string;
      }) => {
        const labelId = query?.labelId;
        const matching = this.threads.filter((thread) => {
          if (
            !this.ignoreSenderFilter &&
            query?.fromEmail &&
            thread.from !== query.fromEmail
          )
            return false;
          if (labelId && this.existingLabelIds.has(labelId)) {
            return thread.labels.has(labelId);
          }
          if (labelId) return true;
          if (query?.type === "all") return true;
          return thread.inInbox;
        });
        const start = pageToken ? Number(pageToken) : 0;
        const end = start + maxResults;
        return {
          threads: matching.slice(start, end).map((thread) => ({
            id: thread.id,
            snippet: "",
            messages: [
              {
                headers: {
                  from: thread.fromHeader ?? `Sender <${thread.from}>`,
                },
                labelIds: [...thread.labels],
              },
            ],
          })),
          nextPageToken: end < matching.length ? String(end) : undefined,
        };
      },
    ),
    removeThreadLabels: vi.fn(async (threadId: string, labelIds: string[]) => {
      if (this.failingThreadIds.has(threadId)) throw new Error("Rate limited");
      const thread = this.threads.find((t) => t.id === threadId);
      for (const labelId of labelIds) thread?.labels.delete(labelId);
    }),
  };
}

function makeThreads(
  prefix: string,
  count: number,
  {
    inInbox,
    labels,
    from = SENDER,
    fromHeader,
  }: { inInbox: boolean; labels: string[]; from?: string; fromHeader?: string },
): FakeThread[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`,
    from,
    fromHeader,
    inInbox,
    labels: new Set(labels),
  }));
}

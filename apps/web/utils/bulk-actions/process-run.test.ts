import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createEmailProvider } from "@/utils/email/provider";
import type { EmailProvider } from "@/utils/email/types";
import { createScopedLogger } from "@/utils/logger";
import { notifyMailboxChanged } from "@/utils/mailbox-push";
import { fetchThreadsPage } from "@/utils/threads/fetch-page";
import type { InboxMessageRefsQuery } from "./message-refs";
import {
  planMessageChanges,
  planThreadChanges,
  runMailboxRunChunk,
} from "./process-run";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/mailbox-push");
vi.mock("@/utils/sleep", () => ({ sleep: vi.fn() }));
vi.mock("@/utils/threads/fetch-page", () => ({ fetchThreadsPage: vi.fn() }));
vi.mock("@/utils/split-inbox/native-categories", () => ({
  resolveNativeThreadsQuery: vi.fn(async ({ query }) => query),
}));
vi.mock("@/utils/bulk-inbox-action/rate-limit", () => ({
  isRateLimitError: (error: unknown) =>
    (error as { rateLimited?: boolean })?.rateLimited === true,
  getRateLimitedUntil: () => Date.now(),
}));

const logger = createScopedLogger("mailbox-run-test");
const CUTOFF = new Date("2026-12-10T00:00:00.000Z");
const OLD = new Date("2026-11-01T00:00:00.000Z");
const NEW = new Date("2026-12-15T00:00:00.000Z");

type FakeMessage = {
  id: string;
  threadId: string;
  date: Date;
  starred?: boolean;
  inInbox: boolean;
  trashed?: boolean;
  unread?: boolean;
};

type Row = {
  jobId: string;
  threadId: string;
  acted: boolean;
  messageIds: string[];
  restoredAt: Date | null;
  restoreFailedAt?: Date | null;
};

let job: Record<string, any>;
let rows: Map<string, Row>;
let messages: FakeMessage[];

describe("runMailboxRunChunk: Get Me To Zero", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rows = new Map();
    messages = [
      { id: "m1", threadId: "old", date: OLD, inInbox: true },
      { id: "m2", threadId: "old", date: OLD, inInbox: true },
      { id: "m3", threadId: "active", date: OLD, inInbox: true },
      { id: "m4", threadId: "active", date: NEW, inInbox: true },
      {
        id: "m5",
        threadId: "starred",
        date: OLD,
        inInbox: true,
        starred: true,
      },
      { id: "m6", threadId: "other-old", date: OLD, inInbox: true },
      { id: "m7", threadId: "other-old", date: OLD, inInbox: false },
    ];
    job = createJob({
      kind: "older_than",
      age: "1w",
      cutoff: CUTOFF.toISOString(),
      includeStarred: false,
      phase: "keep_newer",
    });
    mockStore();
    vi.mocked(createEmailProvider).mockResolvedValue(fakeMailbox());
  });

  it("archives old conversations and keeps recent and starred ones", async () => {
    const outcome = await run();

    expect(outcome.status).toBe("completed");
    expect(inboxIds()).toEqual(["m3", "m4", "m5"]);
    expect(job).toMatchObject({ status: "COMPLETED", actedCount: 2 });
    expect(rows.get("old")).toMatchObject({
      acted: true,
      messageIds: ["m1", "m2"],
    });
    expect(rows.get("active")?.acted).toBe(false);
    expect(rows.get("starred")?.acted).toBe(false);
    expect(notifyMailboxChanged).toHaveBeenCalled();
  });

  it("archives starred conversations when they are included", async () => {
    job.mailboxRun.includeStarred = true;

    await run();

    expect(inboxIds()).toEqual(["m3", "m4"]);
    expect(job.actedCount).toBe(3);
  });

  it("puts back exactly what it archived when undone", async () => {
    await run();
    job.status = "RUNNING";
    job.undoRequestedAt = new Date();

    const outcome = await run();

    expect(outcome.status).toBe("completed");
    expect(inboxIds()).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
    // A message that was archived before the run stays archived.
    expect(messages.find((message) => message.id === "m7")?.inInbox).toBe(
      false,
    );
    expect(job.undoneAt).toBeInstanceOf(Date);
    expect(job.restoredCount).toBe(2);
  });

  it("hands over to the undo when one is asked for mid-run", async () => {
    job.undoRequestedAt = null;
    prisma.bulkInboxActionJob.findUnique.mockImplementation((async () => ({
      ...job,
      undoRequestedAt: new Date(),
    })) as any);

    const outcome = await runMailboxRunChunk({
      job: { ...job, undoRequestedAt: null } as any,
      deadline: Date.now() + 60_000,
      logger,
    });

    expect(outcome.status).toBe("continue");
    expect(inboxIds()).toHaveLength(6);
  });

  it("stops when the run was stopped", async () => {
    job.status = "CANCELLED";

    const outcome = await run();

    expect(outcome.status).toBe("stopped");
    expect(inboxIds()).toHaveLength(6);
  });

  it("keeps a conversation starred outside the inbox, as the list shows it", async () => {
    // A sent reply carries the star; the old inbox mail of the thread stays.
    messages.push(
      { id: "r1", threadId: "replied", date: OLD, inInbox: true },
      {
        id: "r2",
        threadId: "replied",
        date: OLD,
        inInbox: false,
        starred: true,
      },
    );

    await run();

    expect(inboxIds()).toContain("r1");
    expect(rows.get("replied")?.acted).toBe(false);
  });

  it("finishes a page a rate limit interrupted, and undo restores all of it", async () => {
    const mailbox = fakeMailbox();
    const archive = vi.mocked(mailbox.archiveMessages);
    const passedIn = new Set<string>();
    archive.mockImplementationOnce(async (ids: string[]) => {
      for (const id of ids) passedIn.add(id);
      // The provider moved the first message, then hit its rate limit.
      setInbox([ids[0]], false);
      throw Object.assign(new Error("429"), { rateLimited: true });
    });
    vi.mocked(createEmailProvider).mockResolvedValue(mailbox);

    const outcome = await run();

    expect(outcome.status).toBe("completed");
    expect(inboxIds()).toEqual(["m3", "m4", "m5"]);
    expect(job.mailboxRun.pendingMessageIds).toBeUndefined();

    job.status = "RUNNING";
    job.undoRequestedAt = new Date();
    await run();
    for (const id of passedIn) expect(inboxIds()).toContain(id);
    expect(job.undoneAt).toBeInstanceOf(Date);
  });

  it("records a page before changing it, so undo restores a page a provider error cut short", async () => {
    const mailbox = fakeMailbox();
    const passedIn = new Set<string>();
    vi.mocked(mailbox.archiveMessages).mockImplementationOnce(
      async (ids: string[]) => {
        for (const id of ids) passedIn.add(id);
        setInbox([ids[0]], false);
        throw new Error("500 from the provider");
      },
    );
    vi.mocked(createEmailProvider).mockResolvedValue(mailbox);

    await expect(run()).rejects.toThrow("500");
    // process-job fails the run.
    job.status = "FAILED";
    expect(passedIn.size).toBeGreaterThan(0);
    for (const id of passedIn)
      expect(
        [...rows.values()].some(
          (item) => item.acted && item.messageIds.includes(id),
        ),
      ).toBe(true);

    job.status = "RUNNING";
    job.undoRequestedAt = new Date();
    const outcome = await run();

    expect(outcome.status).toBe("completed");
    expect(inboxIds()).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
  });

  it("drops a page when a stop lands between planning and recording it", async () => {
    const mailbox = fakeMailbox();
    const list = vi.mocked(mailbox.listInboxMessageRefs);
    const original = list.getMockImplementation()!;
    list.mockImplementation(async (query) => {
      // Stop lands once the old mail is listed for changing.
      if (query.before) job.status = "CANCELLED";
      return original(query);
    });
    vi.mocked(createEmailProvider).mockResolvedValue(mailbox);

    const outcome = await run();

    expect(outcome.status).toBe("stopped");
    expect(mailbox.archiveMessages).not.toHaveBeenCalled();
    expect([...rows.values()].some((item) => item.acted)).toBe(false);
  });

  it("undoes the page in flight when Stop then Undo land while it is changed", async () => {
    const mailbox = fakeMailbox();
    const archive = vi.mocked(mailbox.archiveMessages);
    archive.mockImplementationOnce(async (ids: string[]) => {
      // Stop, then Undo: the undo restarts the run while this page runs.
      job.status = "CANCELLED";
      job.status = "RUNNING";
      job.undoRequestedAt = new Date();
      setInbox(ids, false);
    });
    vi.mocked(createEmailProvider).mockResolvedValue(mailbox);

    const first = await run();
    expect(first.status).toBe("continue");

    // The undo's own chunk runs once the old one let go of the lease.
    const outcome = await run();

    expect(outcome.status).toBe("completed");
    expect(inboxIds()).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
    expect(job.undoneAt).toBeInstanceOf(Date);
  });

  it("puts back the rest when one conversation can't be, and retries that one later", async () => {
    await run();
    const mailbox = fakeMailbox();
    let broken = true;
    vi.mocked(mailbox.unarchiveMessages).mockImplementation(
      async (ids: string[]) => {
        if (broken && ids.includes("m6")) throw new Error("400 invalid id");
        setInbox(ids, true);
      },
    );
    vi.mocked(createEmailProvider).mockResolvedValue(mailbox);
    job.status = "RUNNING";
    job.undoRequestedAt = new Date();

    const outcome = await run();

    expect(outcome.status).toBe("stopped");
    expect(job.status).toBe("FAILED");
    expect(job.error).toBe("1 conversation couldn't be put back.");
    expect(job.undoneAt).toBeNull();
    expect(inboxIds()).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(rows.get("other-old")?.restoreFailedAt).toBeInstanceOf(Date);

    // Undo asked again (undoBulkRun clears the failures and restarts it).
    broken = false;
    for (const item of rows.values()) item.restoreFailedAt = null;
    job.status = "RUNNING";
    const retried = await run();

    expect(retried.status).toBe("completed");
    expect(inboxIds()).toEqual(["m1", "m2", "m3", "m4", "m5", "m6"]);
    expect(job.undoneAt).toBeInstanceOf(Date);
  });
});

describe("runMailboxRunChunk: whole view", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rows = new Map();
    messages = [
      { id: "a1", threadId: "a", date: OLD, inInbox: true },
      { id: "a2", threadId: "a", date: NEW, inInbox: false },
      { id: "b1", threadId: "b", date: OLD, inInbox: false },
      { id: "c1", threadId: "c", date: NEW, inInbox: true },
    ];
    job = createJob({ kind: "view", query: { labelId: "Label_1" } });
    mockStore();
    vi.mocked(createEmailProvider).mockResolvedValue(fakeMailbox());
    // A label view: archived conversations stay in the view.
    vi.mocked(fetchThreadsPage).mockImplementation(async ({ pageToken }) => {
      const threadIds = ["a", "b", "c"];
      const start = Number(pageToken ?? 0);
      const page = threadIds.slice(start, start + 2);
      return {
        threads: page.map((id) => ({
          id,
          snippet: "",
          messages: messages
            .filter((message) => message.threadId === id && !message.trashed)
            .map((message) => ({
              id: message.id,
              threadId: id,
              labelIds: [
                ...(message.inInbox ? ["INBOX"] : []),
                ...(message.unread ? ["UNREAD"] : []),
                "Label_1",
              ],
            })),
        })) as any,
        nextPageToken:
          start + 2 < threadIds.length ? String(start + 2) : undefined,
      };
    });
  });

  it("marks done every conversation in the view, across pages", async () => {
    const outcome = await run();

    expect(outcome.status).toBe("completed");
    expect(inboxIds()).toEqual([]);
    expect(rows.get("a")).toMatchObject({ acted: true, messageIds: ["a1"] });
    // Nothing of b was in the inbox, so it is only noted.
    expect(rows.get("b")?.acted).toBe(false);
    expect(job.actedCount).toBe(2);
    expect(fetchThreadsPage).toHaveBeenCalledWith(
      expect.objectContaining({
        query: { labelId: "Label_1" },
        messageFormat: "metadata",
      }),
    );
  });

  it("marks every conversation read and puts back exactly the unread ones", async () => {
    job.action = "mark_read_threads";
    messages = [
      { id: "a1", threadId: "a", date: OLD, inInbox: true, unread: true },
      { id: "a2", threadId: "a", date: NEW, inInbox: false },
      { id: "c1", threadId: "c", date: NEW, inInbox: true, unread: true },
    ];

    await run();
    expect(messages.some((message) => message.unread)).toBe(false);
    expect(rows.get("b")?.acted).toBe(false);

    job.status = "RUNNING";
    job.undoRequestedAt = new Date();
    await run();
    expect(
      messages.filter((message) => message.unread).map(({ id }) => id),
    ).toEqual(["a1", "c1"]);
  });

  it("trashes every message of each conversation and restores it on undo", async () => {
    job.action = "trash_threads";

    await run();
    expect(messages.every((message) => message.trashed)).toBe(true);

    job.status = "RUNNING";
    job.undoRequestedAt = new Date();
    await run();
    expect(messages.some((message) => message.trashed)).toBe(false);
  });
});

describe("planMessageChanges", () => {
  beforeEach(() => {
    rows = new Map();
    job = createJob({ kind: "view", query: {} });
    mockStore();
  });

  it("skips kept conversations and adds only new messages to changed ones", async () => {
    rows.set("kept", row("kept", false, []));
    rows.set("done", row("done", true, ["d1"]));

    const changes = await planMessageChanges(
      job.id,
      [
        { id: "k1", threadId: "kept" },
        { id: "d1", threadId: "done" },
        { id: "d2", threadId: "done" },
        { id: "n1", threadId: "new" },
        { id: "x1", threadId: "beyond-limit" },
      ],
      1,
    );

    expect(changes.messageIds).toEqual(["d2", "n1"]);
    expect(changes.grownThreads).toEqual([
      { threadId: "done", messageIds: ["d2"] },
    ]);
    expect(changes.newThreads).toEqual([
      { threadId: "new", messageIds: ["n1"] },
    ]);
  });
});

describe("planThreadChanges: read state", () => {
  const threads = [
    {
      id: "t1",
      messages: [
        { id: "1", labelIds: ["INBOX", "UNREAD"] },
        { id: "2", labelIds: ["INBOX"] },
      ],
    },
    {
      id: "t2",
      messages: [
        { id: "3", labelIds: ["INBOX"] },
        { id: "4", labelIds: ["SENT"] },
      ],
    },
  ] as any;

  it("marks read only unread messages", () => {
    expect(planThreadChanges(threads, "mark_read_threads")).toMatchObject({
      messageIds: ["1"],
      skippedThreadIds: ["t2"],
    });
  });

  it("marks unread the latest message of conversations with nothing unread", () => {
    expect(planThreadChanges(threads, "mark_unread_threads")).toMatchObject({
      messageIds: ["4"],
      skippedThreadIds: ["t1"],
    });
  });
});

describe("planThreadChanges", () => {
  it("archives inbox messages and trashes everything not yet in trash", () => {
    const threads = [
      {
        id: "t1",
        messages: [
          { id: "1", labelIds: ["INBOX"] },
          { id: "2", labelIds: ["SENT"] },
        ],
      },
      { id: "t2", messages: [{ id: "3", labelIds: ["TRASH"] }] },
    ] as any;

    expect(planThreadChanges(threads, "archive_threads")).toMatchObject({
      messageIds: ["1"],
      skippedThreadIds: ["t2"],
    });
    expect(planThreadChanges(threads, "trash_threads")).toMatchObject({
      messageIds: ["1", "2"],
      skippedThreadIds: ["t2"],
    });
  });
});

function run() {
  return runMailboxRunChunk({
    job: { ...job } as any,
    deadline: Date.now() + 60_000,
    logger,
  });
}

function inboxIds() {
  return messages
    .filter((message) => message.inInbox && !message.trashed)
    .map((message) => message.id);
}

function row(threadId: string, acted: boolean, messageIds: string[]): Row {
  return { jobId: "job-1", threadId, acted, messageIds, restoredAt: null };
}

function createJob(mailboxRun: Record<string, unknown>) {
  return {
    id: "job-1",
    emailAccountId: "account-1",
    status: "RUNNING",
    action: "archive_threads",
    mailboxRun: { passActed: false, ...mailboxRun },
    pageToken: null,
    rateLimitedUntil: null,
    undoRequestedAt: null,
    undoneAt: null,
    processedCount: 0,
    matchedCount: 0,
    actedCount: 0,
    skippedCount: 0,
    restoredCount: 0,
  } as Record<string, any>;
}

function setInbox(ids: string[], inInbox: boolean) {
  for (const message of messages)
    if (ids.includes(message.id)) message.inInbox = inInbox;
}

function fakeMailbox(pageSize = 2) {
  const setTrashed = async (ids: string[], trashed: boolean) => {
    for (const message of messages)
      if (ids.includes(message.id)) message.trashed = trashed;
  };
  return {
    name: "google",
    listInboxMessageRefs: vi.fn(
      async ({
        before,
        after,
        starred,
        anyFolder,
        pageToken,
      }: InboxMessageRefsQuery & { pageToken?: string }) => {
        const matching = messages.filter(
          (message) =>
            (anyFolder || message.inInbox) &&
            !message.trashed &&
            (!before || message.date < before) &&
            (!after || message.date >= after) &&
            (!starred || message.starred),
        );
        const start = Number(pageToken ?? 0);
        return {
          messages: matching
            .slice(start, start + pageSize)
            .map(({ id, threadId }) => ({ id, threadId })),
          nextPageToken:
            start + pageSize < matching.length
              ? String(start + pageSize)
              : undefined,
        };
      },
    ),
    archiveMessages: vi.fn(async (ids: string[]) => setInbox(ids, false)),
    unarchiveMessages: vi.fn(async (ids: string[]) => setInbox(ids, true)),
    markMessagesReadState: vi.fn(async (ids: string[], read: boolean) => {
      for (const message of messages)
        if (ids.includes(message.id)) message.unread = !read;
    }),
    trashMessages: vi.fn((ids: string[]) => setTrashed(ids, true)),
    untrashMessages: vi.fn((ids: string[]) => setTrashed(ids, false)),
  } as unknown as EmailProvider;
}

function mockStore() {
  const apply = (data: Record<string, any>) => {
    for (const [key, value] of Object.entries(data)) {
      job[key] =
        value && typeof value === "object" && "increment" in value
          ? job[key] + value.increment
          : value;
    }
  };
  prisma.emailAccount.findUnique.mockResolvedValue({
    account: { provider: "google" },
  } as any);
  prisma.bulkInboxActionJob.findUnique.mockImplementation((async () => ({
    ...job,
  })) as any);
  prisma.bulkInboxActionJob.update.mockImplementation((async ({
    data,
  }: any) => {
    apply(data);
    return job;
  }) as any);
  prisma.bulkInboxActionJob.updateMany.mockImplementation((async ({
    where,
    data,
  }: any) => {
    if (where.status && where.status !== job.status) return { count: 0 };
    if (where.undoRequestedAt === null && job.undoRequestedAt)
      return { count: 0 };
    apply(data);
    return { count: 1 };
  }) as any);
  prisma.bulkInboxActionThread.findMany.mockImplementation((async ({
    where,
    take,
  }: any) => {
    let found = [...rows.values()].filter((item) => item.jobId === where.jobId);
    if (where.threadId?.in)
      found = found.filter((item) => where.threadId.in.includes(item.threadId));
    if (where.acted !== undefined)
      found = found.filter((item) => item.acted === where.acted);
    if (where.restoredAt === null)
      found = found.filter((item) => item.restoredAt === null);
    if (where.restoreFailedAt === null)
      found = found.filter((item) => !item.restoreFailedAt);
    return take ? found.slice(0, take) : found;
  }) as any);
  prisma.bulkInboxActionThread.count.mockImplementation(
    (async ({ where }: any) =>
      [...rows.values()].filter(
        (item) =>
          item.jobId === where.jobId &&
          (where.acted === undefined || item.acted === where.acted) &&
          (where.restoredAt !== null || item.restoredAt === null),
      ).length) as any,
  );
  prisma.bulkInboxActionThread.createMany.mockImplementation((async ({
    data,
  }: any) => {
    for (const item of data)
      if (!rows.has(item.threadId))
        rows.set(item.threadId, {
          jobId: item.jobId,
          threadId: item.threadId,
          acted: item.acted ?? false,
          messageIds: item.messageIds ?? [],
          restoredAt: null,
        });
    return { count: data.length };
  }) as any);
  prisma.bulkInboxActionThread.update.mockImplementation((async ({
    where,
    data,
  }: any) => {
    const item = rows.get(where.jobId_threadId.threadId);
    if (item) item.messageIds.push(...data.messageIds.push);
    return item;
  }) as any);
  prisma.bulkInboxActionThread.updateMany.mockImplementation((async ({
    where,
    data,
  }: any) => {
    const threadIds: string[] =
      typeof where.threadId === "string" ? [where.threadId] : where.threadId.in;
    for (const threadId of threadIds) {
      const item = rows.get(threadId);
      if (item) Object.assign(item, data);
    }
    return { count: threadIds.length };
  }) as any);
  prisma.$transaction.mockImplementation((async (operations: unknown) =>
    typeof operations === "function"
      ? operations(prisma)
      : Promise.all(operations as Promise<unknown>[])) as any);
}

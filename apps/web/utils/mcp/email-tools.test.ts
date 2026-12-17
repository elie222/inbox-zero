import { beforeEach, describe, expect, it, vi } from "vitest";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { createTestLogger } from "@/__tests__/helpers";
import type { ParsedMessage } from "@/utils/types";
import { followMutedLabelChange } from "@/utils/mute/mute";
import {
  clearRemindersLeavingInbox,
  restoreRemindersReturningToInbox,
} from "@/utils/snooze/reminder-label";
import {
  createDraftForMcp,
  createLabelForMcp,
  deleteDraftForMcp,
  getAttachmentForMcp,
  listDraftsForMcp,
  listLabelsForMcp,
  listThreadsForMcp,
  readThreadForMcp,
  searchContactsForMcp,
  searchInboxForMcp,
  updateDraftForMcp,
  updateThreadsForMcp,
} from "./email-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/email/provider");
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/mute/mute", () => ({ followMutedLabelChange: vi.fn() }));
vi.mock("@/utils/snooze/reminder-label", () => ({
  clearRemindersLeavingInbox: vi.fn(),
  restoreRemindersReturningToInbox: vi.fn(),
}));

const logger = createTestLogger();
const emailAccount = {
  id: "account_1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};

function message(overrides: Partial<ParsedMessage> = {}): ParsedMessage {
  return {
    id: "message-1",
    threadId: "thread-1",
    snippet: "Can we meet Thursday?",
    historyId: "",
    inline: [],
    headers: {
      from: "contact@example.com",
      to: "owner@example.com",
      subject: "Question",
      date: "2026-02-18T00:00:00.000Z",
    },
    subject: "Question",
    date: "2026-02-18T00:00:00.000Z",
    textPlain: "Can we meet Thursday about the contract?",
    ...overrides,
  };
}

describe("MCP email tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
  });

  it("returns search metadata without message bodies", async () => {
    const searchMessages = vi.fn().mockResolvedValue({
      messages: [message({ textPlain: "SECRET BODY" })],
      nextPageToken: "page-2",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      searchMessages,
    } as never);

    const result = await searchInboxForMcp({
      userId: "user_1",
      query: "from:contact@example.com",
      logger,
    });

    expect(searchMessages).toHaveBeenCalledWith({
      query: "from:contact@example.com",
      maxResults: 10,
      pageToken: undefined,
    });
    expect(result.hasMore).toBe(true);
    expect(result.messages[0]).toMatchObject({
      messageId: "message-1",
      threadId: "thread-1",
      snippet: "Can we meet Thursday?",
      from: "contact@example.com",
    });
    expect(JSON.stringify(result)).not.toContain("SECRET BODY");
  });

  it("reads the latest messages in a thread", async () => {
    const getThreadMessages = vi.fn().mockResolvedValue([
      message({ id: "old", textPlain: "older" }),
      message({
        id: "new",
        textPlain: "latest question",
        snippet: "latest question",
      }),
    ]);
    vi.mocked(createEmailProvider).mockResolvedValue({
      getThreadMessages,
    } as never);

    const result = await readThreadForMcp({
      userId: "user_1",
      threadId: "thread-1",
      maxMessages: 1,
      logger,
    });

    expect(result.truncated).toBe(true);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.messageId).toBe("new");
    expect(result.messages[0]?.content).toContain("latest question");
  });

  it("creates a mailbox draft and does not send", async () => {
    const createDraft = vi.fn().mockResolvedValue({ id: "draft-1" });
    const sendEmail = vi.fn();
    vi.mocked(createEmailProvider).mockResolvedValue({
      createDraft,
      sendEmail,
    } as never);

    const result = await createDraftForMcp({
      userId: "user_1",
      to: "contact@example.com",
      subject: "Thursday",
      body: "See you then.",
      logger,
    });

    expect(createDraft).toHaveBeenCalledWith({
      to: "contact@example.com",
      subject: "Thursday",
      messageHtml: "<p>See you then.</p>",
    });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      draftId: "draft-1",
      sent: false,
    });
  });

  it("creates a threaded reply draft with cc and bcc", async () => {
    const getMessage = vi.fn().mockResolvedValue(message({ id: "msg-orig" }));
    const createDraft = vi.fn().mockResolvedValue({ id: "draft-2" });
    vi.mocked(createEmailProvider).mockResolvedValue({
      getMessage,
      createDraft,
    } as never);

    const result = await createDraftForMcp({
      userId: "user_1",
      to: "contact@example.com",
      cc: "cc@example.com",
      bcc: "bcc@example.com",
      subject: "Re: Question",
      body: "Works for me.",
      replyToMessageId: "msg-orig",
      logger,
    });

    expect(getMessage).toHaveBeenCalledWith("msg-orig");
    expect(createDraft).toHaveBeenCalledWith({
      to: "contact@example.com",
      cc: "cc@example.com",
      bcc: "bcc@example.com",
      subject: "Re: Question",
      messageHtml: "<p>Works for me.</p>",
      replyToMessageId: "msg-orig",
    });
    expect(result.draftId).toBe("draft-2");
  });

  it("lists threads for a system folder and computes unread state", async () => {
    const getThreadsWithQuery = vi.fn().mockResolvedValue({
      threads: [
        {
          id: "thread-1",
          messages: [message({ labelIds: ["INBOX", "UNREAD"] })],
        },
      ],
      nextPageToken: "next-1",
    });
    vi.mocked(createEmailProvider).mockResolvedValue({
      getThreadsWithQuery,
    } as never);

    const result = await listThreadsForMcp({
      userId: "user_1",
      folder: "unread",
      maxResults: 15,
      logger,
    });

    expect(getThreadsWithQuery).toHaveBeenCalledWith({
      query: { type: "unread", isUnread: true },
      maxResults: 15,
      pageToken: undefined,
      messageFormat: "metadata",
      skipParticipantMessages: true,
    });
    expect(result.hasMore).toBe(true);
    expect(result.threads[0]).toMatchObject({
      threadId: "thread-1",
      unread: true,
      messageCount: 1,
    });
  });

  it("batch-updates threads with archive, labels, and partial failure reporting", async () => {
    const archiveThread = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Thread not found"));
    const getLabels = vi
      .fn()
      .mockResolvedValue([{ id: "lbl_1", name: "VIP", type: "user" }]);
    const getThreadMessages = vi
      .fn()
      .mockResolvedValue([message({ id: "msg-1" })]);
    const labelMessage = vi.fn().mockResolvedValue({});
    const removeThreadLabels = vi.fn().mockResolvedValue(undefined);
    vi.mocked(createEmailProvider).mockResolvedValue({
      archiveThread,
      getLabels,
      getThreadMessages,
      labelMessage,
      removeThreadLabels,
    } as never);

    const result = await updateThreadsForMcp({
      userId: "user_1",
      threadIds: ["thread-1", "thread-2"],
      action: "archive",
      addLabelIds: ["lbl_1"],
      removeLabelIds: ["lbl_old"],
      logger,
    });

    expect(archiveThread).toHaveBeenCalledWith("thread-1", "owner@example.com");
    expect(labelMessage).toHaveBeenCalledWith({
      messageId: "msg-1",
      labelId: "lbl_1",
      labelName: "VIP",
    });
    expect(removeThreadLabels).toHaveBeenCalledWith("thread-1", ["lbl_old"]);
    expect(result.updatedThreadIds).toEqual(["thread-1"]);
    expect(result.failed).toEqual([
      { threadId: "thread-2", error: "Thread not found" },
    ]);
  });

  it("ends the Reminder mark on archive and restores it on unarchive", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      archiveThread: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("Thread not found")),
      unarchiveThread: vi.fn().mockResolvedValue(undefined),
    } as never);

    await updateThreadsForMcp({
      userId: "user_1",
      threadIds: ["thread-1", "thread-2"],
      action: "archive",
      logger,
    });
    expect(clearRemindersLeavingInbox).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "account_1",
        threadIds: ["thread-1"],
      }),
    );
    expect(restoreRemindersReturningToInbox).not.toHaveBeenCalled();
    expect(followMutedLabelChange).not.toHaveBeenCalled();

    vi.mocked(clearRemindersLeavingInbox).mockClear();
    await updateThreadsForMcp({
      userId: "user_1",
      threadIds: ["thread-1"],
      action: "unarchive",
      logger,
    });
    expect(restoreRemindersReturningToInbox).toHaveBeenCalledWith(
      expect.objectContaining({ threadIds: ["thread-1"] }),
    );
    expect(clearRemindersLeavingInbox).not.toHaveBeenCalled();
  });

  it("records a mute when the Muted label is added or removed", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getLabels: vi.fn().mockResolvedValue([
        { id: "lbl_muted", name: "Inbox Zero/Muted", type: "user" },
        { id: "lbl_vip", name: "VIP", type: "user" },
      ]),
      getThreadMessages: vi.fn().mockResolvedValue([message({ id: "msg-1" })]),
      labelMessage: vi.fn().mockResolvedValue({}),
      removeThreadLabels: vi.fn().mockResolvedValue(undefined),
    } as never);

    await updateThreadsForMcp({
      userId: "user_1",
      threadIds: ["thread-1"],
      addLabelIds: ["lbl_muted"],
      removeLabelIds: ["lbl_vip", "lbl_gone"],
      logger,
    });

    expect(followMutedLabelChange).toHaveBeenCalledWith({
      emailAccountId: "account_1",
      threadIds: ["thread-1"],
      added: [{ name: "Inbox Zero/Muted" }],
      removed: [{ name: "VIP" }],
    });
    expect(clearRemindersLeavingInbox).not.toHaveBeenCalled();
  });

  it("rejects updateThreadsForMcp when no action or label changes are provided", async () => {
    await expect(
      updateThreadsForMcp({
        userId: "user_1",
        threadIds: ["thread-1"],
        logger,
      }),
    ).rejects.toThrow("at least one");
  });

  it("lists and creates labels", async () => {
    vi.mocked(createEmailProvider).mockResolvedValue({
      getLabels: vi
        .fn()
        .mockResolvedValue([{ id: "lbl_1", name: "Receipts", type: "user" }]),
      getFolderCounts: vi
        .fn()
        .mockResolvedValue([{ id: "INBOX", unreadCount: 5, totalCount: 12 }]),
      createLabel: vi
        .fn()
        .mockResolvedValue({ id: "lbl_2", name: "Urgent", type: "user" }),
    } as never);

    const listed = await listLabelsForMcp({ userId: "user_1", logger });
    expect(listed.labels).toEqual([
      { id: "lbl_1", name: "Receipts", type: "user" },
    ]);
    expect(listed.folderCounts).toHaveLength(1);

    const created = await createLabelForMcp({
      userId: "user_1",
      name: "Urgent",
      logger,
    });
    expect(created.label).toEqual({
      id: "lbl_2",
      name: "Urgent",
      type: "user",
    });
  });

  it("lists drafts by their draft ID so update and delete can target them", async () => {
    const getDrafts = vi.fn().mockResolvedValue([message({ id: "message-1" })]);
    const getDraftReferenceForMessage = vi
      .fn()
      .mockResolvedValue({ id: "draft-1" });
    const getDraft = vi.fn().mockResolvedValue(message({ id: "message-1" }));
    const updateDraft = vi.fn().mockResolvedValue(undefined);
    const deleteDraft = vi.fn().mockResolvedValue(true);
    vi.mocked(createEmailProvider).mockResolvedValue({
      getDrafts,
      getDraftReferenceForMessage,
      getDraft,
      updateDraft,
      deleteDraft,
    } as never);

    const listed = await listDraftsForMcp({ userId: "user_1", logger });
    const draftId = listed.drafts[0]?.draftId;
    expect(getDraftReferenceForMessage).toHaveBeenCalledWith("message-1");
    expect(draftId).toBe("draft-1");

    const updated = await updateDraftForMcp({
      userId: "user_1",
      draftId: draftId!,
      subject: "Updated",
      body: "New body",
      logger,
    });
    expect(getDraft).toHaveBeenCalledWith("draft-1");
    expect(updateDraft).toHaveBeenCalledWith("draft-1", {
      subject: "Updated",
      messageHtml: "<p>New body</p>",
    });
    expect(updated.updated).toBe(true);

    const deleted = await deleteDraftForMcp({
      userId: "user_1",
      draftId: draftId!,
      logger,
    });
    expect(deleteDraft).toHaveBeenCalledWith("draft-1");
    expect(deleted.deleted).toBe(true);
  });

  it("searches contacts and reads attachment text within size limit", async () => {
    const searchContacts = vi
      .fn()
      .mockResolvedValue([{ email: "alice@example.com", name: "Alice" }]);
    const streamOf = (...chunks: Uint8Array[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });
    const getAttachmentStream = vi
      .fn()
      .mockResolvedValueOnce(streamOf(Buffer.from("Hello")))
      .mockResolvedValueOnce(streamOf(new Uint8Array([0, 1, 2])))
      .mockResolvedValueOnce(
        streamOf(
          new Uint8Array(4 * 1024 * 1024),
          new Uint8Array(2 * 1024 * 1024),
        ),
      );
    vi.mocked(createEmailProvider).mockResolvedValue({
      searchContacts,
      getAttachmentStream,
    } as never);

    const contacts = await searchContactsForMcp({
      userId: "user_1",
      query: "Alice",
      logger,
    });
    expect(contacts.contacts).toHaveLength(1);

    const attachment = await getAttachmentForMcp({
      userId: "user_1",
      messageId: "msg-1",
      attachmentId: "att-1",
      logger,
    });
    expect(attachment).toMatchObject({ size: 5, text: "Hello" });

    await expect(
      getAttachmentForMcp({
        userId: "user_1",
        messageId: "msg-1",
        attachmentId: "binary",
        logger,
      }),
    ).rejects.toThrow("Text can only be read");

    await expect(
      getAttachmentForMcp({
        userId: "user_1",
        messageId: "msg-1",
        attachmentId: "att-2",
        logger,
      }),
    ).rejects.toThrow("too large");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { auth, gmail_v1 } from "@googleapis/gmail";
import type { EmailThread } from "@/utils/email/types";
import type { ParsedMessage } from "@/utils/types";
import { GmailLabel } from "@/utils/gmail/label";
import * as gmailLabelModule from "@/utils/gmail/label";
import * as gmailThreadModule from "@/utils/gmail/thread";
import { DraftNotFoundError } from "@/utils/error";
import { GmailProvider } from "./google";

const {
  envMock,
  gmailMailMock,
  gmailDraftMock,
  gmailSignatureMock,
  bulkActionTrackingMock,
} = vi.hoisted(() => ({
  envMock: {
    NEXT_PUBLIC_AUTO_DRAFT_DISABLED: false,
    EMAIL_ENCRYPT_SECRET: "test-encrypt-secret",
    EMAIL_ENCRYPT_SALT: "test-encrypt-salt",
  },
  gmailMailMock: {
    draftEmail: vi.fn().mockResolvedValue({ data: { id: "draft-1" } }),
    forwardEmail: vi.fn(),
    replyToEmail: vi.fn(),
    sendEmailWithPlainText: vi.fn(),
    sendEmailWithHtml: vi.fn(),
  },
  gmailDraftMock: {
    getDraft: vi.fn(),
    deleteDraft: vi.fn(),
    sendDraft: vi.fn(),
  },
  gmailSignatureMock: {
    getGmailSignatures: vi.fn().mockResolvedValue([]),
  },
  bulkActionTrackingMock: {
    publishBulkActionToTinybird: vi.fn().mockResolvedValue(undefined),
    updateEmailMessagesForSender: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@/env", () => ({
  env: envMock,
}));

vi.mock("@/utils/gmail/mail", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/gmail/mail")>();
  return { ...actual, ...gmailMailMock };
});

vi.mock("@/utils/gmail/draft", () => gmailDraftMock);

vi.mock("@/utils/gmail/signature-settings", () => gmailSignatureMock);
vi.mock("@/utils/email/bulk-action-tracking", () => bulkActionTrackingMock);
vi.mock("@/utils/gmail/oauth", () => ({
  isGoogleOauthEmulationEnabled: vi.fn(() => false),
  getGoogleGmailApiRootUrl: vi.fn(() => "https://gmail.googleapis.com/"),
}));

describe("GmailProvider.getLabelById", () => {
  it("returns null for a deleted label with strict lookup enabled", async () => {
    const error = Object.assign(new Error("Label not found"), { code: 404 });
    const get = vi.fn().mockRejectedValue(error);
    const provider = new GmailProvider({ users: { labels: { get } } } as any);

    await expect(
      provider.getLabelById("label-1", { throwOnError: true }),
    ).resolves.toBeNull();
  });

  it("throws lookup failures for strict callers and preserves the default", async () => {
    const error = Object.assign(new Error("Access denied"), { code: 403 });
    const get = vi.fn().mockRejectedValue(error);
    const provider = new GmailProvider({ users: { labels: { get } } } as any);

    await expect(
      provider.getLabelById("label-1", { throwOnError: true }),
    ).rejects.toBe(error);
    await expect(provider.getLabelById("label-1")).resolves.toBeNull();
  });
});

describe("GmailProvider.countMessages", () => {
  it.each([
    0, 7, 47,
  ])("uses exact label message count %s, not thread counts or search estimates", async (count) => {
    const get = vi
      .fn()
      .mockResolvedValue({ data: { messagesTotal: count, threadsTotal: 2 } });
    const list = vi.fn();
    const provider = new GmailProvider({
      users: { labels: { get }, messages: { list } },
    } as any);
    await expect(provider.countMessages({ labelId: "label-1" })).resolves.toBe(
      count,
    );
    expect(get).toHaveBeenCalledWith({ userId: "me", id: "label-1" });
    expect(list).not.toHaveBeenCalled();
  });

  it("uses the profile's exact mailbox count when no label is specified", async () => {
    const getProfile = vi
      .fn()
      .mockResolvedValue({ data: { messagesTotal: 123 } });
    const provider = new GmailProvider({ users: { getProfile } } as any);
    await expect(provider.countMessages({})).resolves.toBe(123);
  });

  it("does not silently ignore Outlook folder scopes", async () => {
    const getProfile = vi.fn();
    const provider = new GmailProvider({ users: { getProfile } } as any);
    await expect(
      provider.countMessages({ folderId: "folder-1" }),
    ).rejects.toThrow("folder");
    expect(getProfile).not.toHaveBeenCalled();
  });

  it("does not invent zero when an exact count is unavailable", async () => {
    const get = vi.fn().mockResolvedValue({ data: { threadsTotal: 7 } });
    const provider = new GmailProvider({ users: { labels: { get } } } as any);
    await expect(
      provider.countMessages({ labelId: "label-1" }),
    ).rejects.toThrow("exact message count");
  });
});

describe("GmailProvider.searchMessages structured search", () => {
  it.each([
    "term",
    "phrase",
  ] as const)("does not turn whitespace-only %s text into an empty Gmail literal", async (match) => {
    const list = vi.fn().mockResolvedValue({ data: { messages: [] } });
    const provider = new GmailProvider(createGmailClient({ list }));
    await provider.searchMessages({
      query: "",
      mailboxSearch: {
        mailbox: "all",
        text: { kind: "text", field: "subject", value: " \t ", match },
        read: false,
      },
    });
    expect(list.mock.calls[0]?.[0]).toMatchObject({ q: "is:unread" });
  });

  it("compiles typed chips and treats provider-looking text literally", async () => {
    const list = vi
      .fn()
      .mockResolvedValue({ data: { messages: [], nextPageToken: "next" } });
    const provider = new GmailProvider(createGmailClient({ list }));
    const result = await provider.searchMessages({
      query: "",
      mailboxSearch: {
        mailbox: "sent",
        text: {
          kind: "text",
          field: "any",
          value: "in:trash invoice",
          match: "term",
        },
        read: false,
        starred: true,
        hasAttachment: true,
      },
    });
    expect(list.mock.calls[0]?.[0]).toMatchObject({
      q: '"in:trash" "invoice" in:sent is:unread is:starred has:attachment',
    });
    expect(result.nextPageToken).toBe("next");
  });
});

describe("GmailProvider.sendEmail", () => {
  it("returns the provider message ID", async () => {
    gmailMailMock.sendEmailWithPlainText.mockResolvedValueOnce({
      data: { id: "sent-message-1" },
    });
    const provider = new GmailProvider({} as any);

    await expect(
      provider.sendEmail({
        to: "recipient@example.com",
        subject: "Subject",
        messageText: "Message",
      }),
    ).resolves.toEqual({ messageId: "sent-message-1" });
  });

  it("fails when the provider omits the message ID", async () => {
    gmailMailMock.sendEmailWithPlainText.mockResolvedValueOnce({ data: {} });
    const provider = new GmailProvider({} as any);

    await expect(
      provider.sendEmail({
        to: "recipient@example.com",
        subject: "Subject",
        messageText: "Message",
      }),
    ).rejects.toThrow("Provider did not return a sent message ID");
  });
});

describe("GmailProvider.bulkArchiveThreads", () => {
  it("archives all supplied messages with one Gmail batch modification", async () => {
    const batchModify = vi.fn().mockResolvedValue({ data: {} });
    const provider = new GmailProvider(createGmailClient({ batchModify }));

    const result = await provider.bulkArchiveThreads(
      [
        { threadId: "thread-1", messageIds: ["message-1", "message-2"] },
        { threadId: "thread-2", messageIds: ["message-3"] },
      ],
      "owner@example.com",
    );

    expect(batchModify).toHaveBeenCalledTimes(1);
    expect(batchModify).toHaveBeenCalledWith({
      userId: "me",
      requestBody: {
        ids: ["message-1", "message-2", "message-3"],
        removeLabelIds: [GmailLabel.INBOX],
      },
    });
    expect(
      bulkActionTrackingMock.publishBulkActionToTinybird,
    ).toHaveBeenCalledWith({
      threadIds: ["thread-1", "thread-2"],
      action: "archive",
      ownerEmail: "owner@example.com",
    });
    expect(result).toEqual({
      succeededThreadIds: ["thread-1", "thread-2"],
      failedThreadIds: [],
    });
  });
});

describe("GmailProvider.bulkArchiveFromSenders", () => {
  it("archives every inbox message from a sender across pages", async () => {
    const inbox = Array.from({ length: 4 }, (_, index) => ({
      id: `message-${index + 1}`,
      threadId: `thread-${index + 1}`,
    }));
    const pageSize = 2;
    // Like Gmail, the next page token is an offset into the live result set,
    // so archiving the first page shifts what the second page returns.
    const list = vi.fn(async ({ pageToken }: { pageToken?: string }) => {
      const offset = pageToken ? Number(pageToken) : 0;
      const messages = inbox.slice(offset, offset + pageSize);
      const next = offset + pageSize;
      return {
        data: {
          messages,
          nextPageToken: next < inbox.length ? String(next) : undefined,
        },
      };
    });
    const batchModify = vi.fn(
      async ({ requestBody }: { requestBody: { ids: string[] } }) => {
        for (const id of requestBody.ids) {
          inbox.splice(
            inbox.findIndex((message) => message.id === id),
            1,
          );
        }
        return { data: {} };
      },
    );
    const provider = new GmailProvider(
      createGmailClient({ list, batchModify } as never),
    );

    await provider.bulkArchiveFromSenders(
      ["sender@example.com"],
      "owner@example.com",
      "account-1",
    );

    const archivedIds = batchModify.mock.calls.flatMap(
      ([request]) => request.requestBody.ids,
    );
    expect(archivedIds.sort()).toEqual([
      "message-1",
      "message-2",
      "message-3",
      "message-4",
    ]);
    expect(inbox).toEqual([]);
  });

  it("stops and throws when listing fails and errors should not be skipped", async () => {
    const list = vi.fn().mockRejectedValue(new Error("Gmail down"));
    const batchModify = vi.fn();
    const provider = new GmailProvider(
      createGmailClient({ list, batchModify } as never),
    );

    await expect(
      provider.bulkArchiveSenderOrThrow(
        "sender@example.com",
        "owner@example.com",
        "account-1",
      ),
    ).rejects.toThrow("Gmail down");
    expect(batchModify).not.toHaveBeenCalled();
  });
});

describe("GmailProvider snapshot mutations", () => {
  it("adds an archive label in the same Gmail batch modification", async () => {
    const batchModify = vi.fn().mockResolvedValue({ data: {} });
    const provider = new GmailProvider(createGmailClient({ batchModify }));

    await provider.archiveMessages(["one", "two"], "label-id");

    expect(batchModify).toHaveBeenCalledOnce();
    expect(batchModify).toHaveBeenCalledWith({
      userId: "me",
      requestBody: {
        ids: ["one", "two"],
        addLabelIds: ["label-id"],
        removeLabelIds: [GmailLabel.INBOX],
      },
    });
  });

  it("deduplicates and chunks archived message IDs", async () => {
    const batchModify = vi.fn().mockResolvedValue({ data: {} });
    const provider = new GmailProvider(createGmailClient({ batchModify }));
    const ids = Array.from({ length: 1001 }, (_, index) => `message-${index}`);

    await provider.archiveMessages([...ids, "message-0"]);

    expect(batchModify).toHaveBeenCalledTimes(2);
    expect(batchModify.mock.calls[0]?.[0]).toEqual({
      userId: "me",
      requestBody: {
        ids: ids.slice(0, 1000),
        removeLabelIds: [GmailLabel.INBOX],
      },
    });
    expect(batchModify.mock.calls[1]?.[0]?.requestBody.ids).toEqual([
      "message-1000",
    ]);
  });

  it("trashes each unique captured message", async () => {
    const trash = vi.fn().mockResolvedValue({ data: {} });
    const provider = new GmailProvider(createGmailClient({ trash }));

    await provider.trashMessages(["one", "one", "two"]);

    expect(trash).toHaveBeenCalledTimes(2);
    expect(trash).toHaveBeenCalledWith({ userId: "me", id: "one" });
    expect(trash).toHaveBeenCalledWith({ userId: "me", id: "two" });
  });

  it("bounds concurrent captured-message trash requests", async () => {
    let active = 0;
    let peakActive = 0;
    const trash = vi.fn().mockImplementation(async () => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return { data: {} };
    });
    const provider = new GmailProvider(createGmailClient({ trash }));

    await provider.trashMessages(
      Array.from({ length: 12 }, (_, index) => `message-${index}`),
    );

    expect(trash).toHaveBeenCalledTimes(12);
    expect(peakActive).toBe(5);
  });

  it("restores captured archive and trash snapshots", async () => {
    const batchModify = vi.fn().mockResolvedValue({ data: {} });
    const untrash = vi.fn().mockResolvedValue({ data: {} });
    const provider = new GmailProvider(
      createGmailClient({ batchModify, untrash }),
    );

    await provider.unarchiveMessages(["one", "one", "two"]);
    await provider.untrashMessages(["one", "one", "two"]);

    expect(batchModify).toHaveBeenCalledWith({
      userId: "me",
      requestBody: { ids: ["one", "two"], addLabelIds: [GmailLabel.INBOX] },
    });
    expect(untrash).toHaveBeenCalledTimes(2);
  });

  it.each([
    true,
    false,
  ])("batches a thousand captured star updates with starred=%s", async (starred) => {
    const batchModify = vi.fn().mockResolvedValue({ data: {} });
    const provider = new GmailProvider(createGmailClient({ batchModify }));
    const ids = Array.from({ length: 1000 }, (_, index) => `message-${index}`);
    await provider.markMessagesStarredState([...ids, "message-0"], starred);
    expect(batchModify).toHaveBeenCalledExactlyOnceWith({
      userId: "me",
      requestBody: starred
        ? { ids, addLabelIds: [GmailLabel.STARRED] }
        : { ids, removeLabelIds: [GmailLabel.STARRED] },
    });
  });

  it.each([
    [true, { removeLabelIds: [GmailLabel.UNREAD] }],
    [false, { addLabelIds: [GmailLabel.UNREAD] }],
  ])("sets captured messages read=%s", async (read, labels) => {
    const batchModify = vi.fn().mockResolvedValue({ data: {} });
    const provider = new GmailProvider(createGmailClient({ batchModify }));

    await provider.markMessagesReadState(["one", "one", "two"], read);

    expect(batchModify).toHaveBeenCalledOnce();
    expect(batchModify).toHaveBeenCalledWith({
      userId: "me",
      requestBody: { ids: ["one", "two"], ...labels },
    });
  });
});

describe("GmailProvider.getThread", () => {
  it("parses the messages returned with the thread without fetching them again", async () => {
    const threadGet = vi.fn().mockResolvedValue({
      data: {
        historyId: "history-1",
        id: "thread-1",
        messages: [
          {
            historyId: "history-1",
            id: "message-1",
            internalDate: "1767225600000",
            labelIds: [GmailLabel.INBOX],
            payload: {
              body: {},
              headers: [
                { name: "From", value: "sender@example.com" },
                { name: "Subject", value: "Subject" },
              ],
              mimeType: "text/plain",
            },
            snippet: "Preview",
            threadId: "thread-1",
          },
        ],
        snippet: "Thread preview",
      },
    });
    const messageGet = vi.fn();
    const provider = new GmailProvider({
      users: {
        messages: { get: messageGet },
        threads: { get: threadGet },
      },
    } as unknown as gmail_v1.Gmail);

    const thread = await provider.getThread("thread-1");

    expect(threadGet).toHaveBeenCalledOnce();
    expect(messageGet).not.toHaveBeenCalled();
    expect(thread).toMatchObject({
      historyId: "history-1",
      id: "thread-1",
      messages: [{ id: "message-1", subject: "Subject" }],
      snippet: "Thread preview",
    });
  });

  it("excludes drafts by default and includes them when requested", async () => {
    const threadGet = vi.fn().mockResolvedValue({
      data: {
        id: "thread-1",
        messages: [
          {
            id: "message-1",
            labelIds: [GmailLabel.INBOX],
            payload: { body: {}, headers: [], mimeType: "text/plain" },
            threadId: "thread-1",
          },
          {
            id: "draft-1",
            labelIds: [GmailLabel.DRAFT],
            payload: { body: {}, headers: [], mimeType: "text/plain" },
            threadId: "thread-1",
          },
        ],
      },
    });
    const provider = new GmailProvider({
      users: { threads: { get: threadGet } },
    } as unknown as gmail_v1.Gmail);

    const thread = await provider.getThread("thread-1");
    const threadWithDrafts = await provider.getThread("thread-1", {
      includeDrafts: true,
    });

    expect(thread.messages.map((message) => message.id)).toEqual(["message-1"]);
    expect(threadWithDrafts.messages.map((message) => message.id)).toEqual([
      "message-1",
      "draft-1",
    ]);
  });
});

describe("GmailProvider.getLatestMessageInThread", () => {
  afterEach(() => {
    envMock.NEXT_PUBLIC_AUTO_DRAFT_DISABLED = false;
    vi.clearAllMocks();
    gmailMailMock.draftEmail.mockResolvedValue({ data: { id: "draft-1" } });
    gmailSignatureMock.getGmailSignatures.mockResolvedValue([]);
  });

  it("returns latest non-draft message when newest message is a draft", async () => {
    const provider = new GmailProvider({} as any);

    vi.spyOn(provider, "getThread").mockResolvedValue(
      createThread([
        createParsedMessage({
          id: "non-draft-older",
          internalDate: "1000",
        }),
        createParsedMessage({
          id: "draft-newest",
          internalDate: "3000",
          labelIds: [GmailLabel.DRAFT],
        }),
        createParsedMessage({
          id: "non-draft-newest",
          internalDate: "2000",
        }),
      ]),
    );

    const latest = await provider.getLatestMessageInThread("thread-1");

    expect(latest?.id).toBe("non-draft-newest");
  });

  it("returns null when all thread messages are drafts", async () => {
    const provider = new GmailProvider({} as any);

    vi.spyOn(provider, "getThread").mockResolvedValue(
      createThread([
        createParsedMessage({
          id: "draft-1",
          internalDate: "1000",
          labelIds: [GmailLabel.DRAFT],
        }),
        createParsedMessage({
          id: "draft-2",
          internalDate: "2000",
          labelIds: [GmailLabel.DRAFT],
        }),
      ]),
    );

    const latest = await provider.getLatestMessageInThread("thread-1");

    expect(latest).toBeNull();
  });

  it("no-ops draftEmail when auto-drafting is disabled", async () => {
    envMock.NEXT_PUBLIC_AUTO_DRAFT_DISABLED = true;
    const provider = new GmailProvider({} as any);

    const result = await provider.draftEmail(
      createParsedMessage({
        id: "message-1",
        internalDate: "1000",
      }),
      { content: "Follow up" },
      "user@example.com",
    );

    expect(result).toEqual({ draftId: "" });
    expect(gmailMailMock.draftEmail).not.toHaveBeenCalled();
  });

  it("passes Gmail send-as aliases when creating drafts", async () => {
    gmailSignatureMock.getGmailSignatures.mockResolvedValue([
      {
        email: "user@example.com",
        signature: "",
        isDefault: true,
        isPrimary: true,
        isVerified: true,
      },
      {
        email: "alias@example.com",
        signature: "",
        isDefault: false,
        isPrimary: false,
        isVerified: true,
      },
    ]);
    const provider = new GmailProvider({} as any);
    const message = createParsedMessage({
      id: "message-1",
      internalDate: "1000",
    });
    const args = { content: "Follow up" };

    const result = await provider.draftEmail(message, args, "user@example.com");

    expect(result).toEqual({ draftId: "draft-1" });
    expect(gmailMailMock.draftEmail).toHaveBeenCalledWith(
      expect.anything(),
      message,
      args,
      ["user@example.com", "alias@example.com"],
    );
  });

  it("drafts replies to mail sent to an alias from that alias", async () => {
    gmailSignatureMock.getGmailSignatures.mockResolvedValue([
      {
        email: "user@example.com",
        signature: "",
        isDefault: true,
        isPrimary: true,
        isVerified: true,
      },
      {
        email: "support@example.com",
        displayName: "Example Support",
        signature: "",
        isDefault: false,
        isPrimary: false,
        isVerified: true,
      },
    ]);
    const provider = new GmailProvider({} as any);
    const message = createParsedMessage({
      id: "message-1",
      internalDate: "1000",
      headers: { to: "Support <Support@example.com>" },
    });

    await provider.draftEmail(
      message,
      { content: "Follow up" },
      "user@example.com",
    );

    expect(gmailMailMock.draftEmail).toHaveBeenCalledWith(
      expect.anything(),
      message,
      { content: "Follow up", from: '"Example Support" <support@example.com>' },
      expect.anything(),
    );
  });

  it("does not draft from an alias Gmail has not verified", async () => {
    gmailSignatureMock.getGmailSignatures.mockResolvedValue([
      {
        email: "user@example.com",
        signature: "",
        isDefault: true,
        isPrimary: true,
        isVerified: true,
      },
      {
        email: "support@example.com",
        signature: "",
        isDefault: false,
        isPrimary: false,
        isVerified: false,
      },
    ]);
    const provider = new GmailProvider({} as any);
    const message = createParsedMessage({
      id: "message-1",
      internalDate: "1000",
      headers: { to: "support@example.com" },
    });

    await provider.draftEmail(
      message,
      { content: "Follow up" },
      "user@example.com",
    );

    expect(gmailMailMock.draftEmail.mock.calls[0][2].from).toBeUndefined();
  });
});

describe("GmailProvider.getSentMessageIds", () => {
  it("filters sent messages with Gmail labelIds and second-accurate date bounds", async () => {
    const list = vi.fn().mockResolvedValue({
      data: {
        messages: [{ id: "message-1", threadId: "thread-1" }],
        nextPageToken: "next-page",
      },
    });
    const provider = new GmailProvider({
      users: { messages: { list } },
    } as any);

    const result = await provider.getSentMessageIds({
      maxResults: 50,
      after: new Date("2026-03-31T12:00:00.000Z"),
      before: new Date("2026-04-30T17:00:00.000Z"),
      pageToken: "page-1",
    });

    expect(list).toHaveBeenCalledWith({
      userId: "me",
      maxResults: 50,
      q: "after:1774958399 before:1777568401",
      pageToken: "page-1",
      labelIds: [GmailLabel.SENT],
    });
    expect(result).toEqual({
      messages: [{ id: "message-1", threadId: "thread-1" }],
      nextPageToken: "next-page",
    });
  });

  it("omits the Gmail search query when no date range is provided", async () => {
    const list = vi.fn().mockResolvedValue({ data: { messages: [] } });
    const provider = new GmailProvider({
      users: { messages: { list } },
    } as any);

    await provider.getSentMessageIds({
      maxResults: 50,
    });

    expect(list).toHaveBeenCalledWith({
      userId: "me",
      maxResults: 50,
      q: undefined,
      pageToken: undefined,
      labelIds: [GmailLabel.SENT],
    });
  });
});

describe("GmailProvider.getThreadsWithQuery", () => {
  it("includes Bcc-only sent recipients only when requested", async () => {
    const list = vi
      .spyOn(gmailThreadModule, "getThreadsWithNextPageToken")
      .mockResolvedValue({ threads: [{ id: "bcc-thread" }] });
    vi.spyOn(gmailThreadModule, "getThreadsBatch").mockResolvedValue([
      {
        id: "bcc-thread",
        messages: [
          {
            id: "sent-bcc",
            labelIds: ["SENT"],
            payload: {
              headers: [
                { name: "To", value: "other@elsewhere.example" },
                { name: "Bcc", value: "Contact <contact@outside.example>" },
              ],
            },
          },
        ],
      },
    ]);
    const oauth = new auth.OAuth2();
    oauth.setCredentials({ access_token: "access-token" });
    const provider = new GmailProvider(new gmail_v1.Gmail({ auth: oauth }));
    const query = { type: "sent", toEmail: "@outside.example" };

    expect((await provider.getThreadsWithQuery({ query })).threads).toEqual([]);
    const result = await provider.getThreadsWithQuery({
      query,
      includeBccRecipients: true,
    });
    expect(result.threads.map(({ id }) => id)).toEqual(["bcc-thread"]);
    expect(list).toHaveBeenLastCalledWith(
      expect.objectContaining({
        q: "{to:outside.example cc:outside.example bcc:outside.example}",
      }),
    );
  });

  it("filters domain candidates on the same inbox message and continues paging", async () => {
    const list = vi
      .spyOn(gmailThreadModule, "getThreadsWithNextPageToken")
      .mockResolvedValueOnce({
        threads: [{ id: "miss" }],
        nextPageToken: "next",
      })
      .mockResolvedValueOnce({
        threads: [{ id: "hit" }],
        nextPageToken: undefined,
      });
    vi.spyOn(gmailThreadModule, "getThreadsBatch")
      .mockResolvedValueOnce([
        {
          id: "miss",
          messages: [
            {
              id: "sub",
              labelIds: ["INBOX"],
              payload: {
                headers: [{ name: "From", value: "user@sub.example.com" }],
              },
            },
            {
              id: "archived",
              labelIds: [],
              payload: {
                headers: [{ name: "From", value: "user@example.com" }],
              },
            },
          ],
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "hit",
          messages: [
            {
              id: "hit",
              labelIds: ["INBOX"],
              payload: {
                headers: [{ name: "From", value: "User <USER@example.com>" }],
              },
            },
          ],
        },
      ]);
    const oauth = new auth.OAuth2();
    oauth.setCredentials({ access_token: "access-token" });
    const provider = new GmailProvider(new gmail_v1.Gmail({ auth: oauth }));
    const result = await provider.getThreadsWithQuery({
      query: { fromEmail: "@example.com", labelIds: ["INBOX"] },
      maxResults: 1,
    });
    expect(result.threads.map(({ id }) => id)).toEqual(["hit"]);
    expect(list).toHaveBeenLastCalledWith(
      expect.objectContaining({
        q: "from:@example.com",
        labelIds: ["INBOX"],
        pageToken: "next",
      }),
    );
  });

  it("finds recipient-domain mail in To or Cc and drops look-alike domains", async () => {
    const list = vi
      .spyOn(gmailThreadModule, "getThreadsWithNextPageToken")
      .mockResolvedValueOnce({
        threads: [{ id: "miss" }, { id: "hit" }, { id: "to" }],
        nextPageToken: undefined,
      });
    const headers = (to: string, cc?: string) => ({
      headers: [
        { name: "From", value: "customer@example.com" },
        { name: "To", value: to },
        ...(cc ? [{ name: "Cc", value: cc }] : []),
      ],
    });
    vi.spyOn(gmailThreadModule, "getThreadsBatch").mockResolvedValueOnce([
      {
        id: "miss",
        messages: [
          {
            id: "miss",
            labelIds: ["INBOX"],
            payload: headers("hello@notrakazo.com"),
          },
        ],
      },
      {
        id: "hit",
        messages: [
          {
            id: "hit",
            labelIds: ["INBOX"],
            payload: headers("me@example.com", "Team <Hello@Rakazo.com>"),
          },
        ],
      },
      {
        id: "to",
        messages: [
          {
            id: "to",
            labelIds: ["INBOX"],
            payload: headers("security@rakazo.com"),
          },
        ],
      },
    ]);
    const oauth = new auth.OAuth2();
    oauth.setCredentials({ access_token: "access-token" });
    const provider = new GmailProvider(new gmail_v1.Gmail({ auth: oauth }));
    const result = await provider.getThreadsWithQuery({
      query: { toEmail: "@rakazo.com", labelIds: ["INBOX"] },
    });
    expect(result.threads.map(({ id }) => id)).toEqual(["hit", "to"]);
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ q: "{to:rakazo.com cc:rakazo.com}" }),
    );
  });

  it('asks Gmail for Cc and matches the subject by "contains" like the app', async () => {
    const list = vi
      .spyOn(gmailThreadModule, "getThreadsWithNextPageToken")
      .mockResolvedValueOnce({
        threads: [
          { id: "hit" },
          { id: "to-only" },
          { id: "part-word" },
          { id: "other-subject" },
        ],
        nextPageToken: undefined,
      });
    const payload = (subject: string, to: string, cc?: string) => ({
      headers: [
        { name: "From", value: "customer@example.com" },
        { name: "Subject", value: subject },
        { name: "To", value: to },
        ...(cc ? [{ name: "Cc", value: cc }] : []),
      ],
    });
    const thread = (id: string, body: ReturnType<typeof payload>) => ({
      id,
      messages: [{ id, labelIds: ["INBOX"], payload: body }],
    });
    vi.spyOn(gmailThreadModule, "getThreadsBatch").mockResolvedValueOnce([
      thread(
        "hit",
        payload(
          "Weekly report #12",
          "me@example.com",
          "Lead <lead@example.org>",
        ),
      ),
      thread("to-only", payload("Weekly report", "lead@example.org")),
      // Part of a word: Gmail's subject: would miss it, the app matches it.
      thread(
        "part-word",
        payload("Biweekly reports", "me@example.com", "lead@example.org"),
      ),
      thread(
        "other-subject",
        payload("Lunch", "me@example.com", "lead@example.org"),
      ),
    ]);
    const oauth = new auth.OAuth2();
    oauth.setCredentials({ access_token: "access-token" });
    const provider = new GmailProvider(new gmail_v1.Gmail({ auth: oauth }));
    const result = await provider.getThreadsWithQuery({
      query: {
        subject: "weekly report",
        ccEmail: "@example.org",
        labelIds: ["INBOX"],
      },
    });
    expect(result.threads.map(({ id }) => id)).toEqual(["hit", "part-word"]);
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ q: "cc:example.org" }),
    );
  });

  it.each([
    { type: "spam", labelIds: [GmailLabel.SPAM] },
    { type: "trash", labelIds: [GmailLabel.TRASH] },
  ])("asks Gmail to include spam and trash for the $type view", async ({
    type,
    labelIds,
  }) => {
    const list = vi
      .spyOn(gmailThreadModule, "getThreadsWithNextPageToken")
      .mockResolvedValue({ threads: [], nextPageToken: undefined });
    vi.spyOn(gmailThreadModule, "getThreadsBatch").mockResolvedValue([]);
    const oauth = new auth.OAuth2();
    oauth.setCredentials({ access_token: "access-token" });
    const provider = new GmailProvider(new gmail_v1.Gmail({ auth: oauth }));

    await provider.getThreadsWithQuery({ query: { type } });

    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ labelIds, includeSpamTrash: true }),
    );
  });

  it("leaves spam and trash out of the starred view", async () => {
    const list = vi
      .spyOn(gmailThreadModule, "getThreadsWithNextPageToken")
      .mockResolvedValue({ threads: [], nextPageToken: undefined });
    vi.spyOn(gmailThreadModule, "getThreadsBatch").mockResolvedValue([]);
    const oauth = new auth.OAuth2();
    oauth.setCredentials({ access_token: "access-token" });
    const provider = new GmailProvider(new gmail_v1.Gmail({ auth: oauth }));

    await provider.getThreadsWithQuery({ query: { type: "starred" } });

    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        labelIds: [GmailLabel.STARRED],
        includeSpamTrash: false,
      }),
    );
  });

  it("uses multiple label IDs in preference to the legacy single label", async () => {
    const getThreadsWithNextPageToken = vi
      .spyOn(gmailThreadModule, "getThreadsWithNextPageToken")
      .mockResolvedValue({ threads: [], nextPageToken: undefined });
    vi.spyOn(gmailThreadModule, "getThreadsBatch").mockResolvedValue([]);
    const provider = new GmailProvider({
      context: {
        _options: {
          auth: { credentials: { access_token: "access-token" } },
        },
      },
    } as any);

    await provider.getThreadsWithQuery({
      query: {
        labelId: "Label_123",
        labelIds: ["Label_123", GmailLabel.INBOX],
      },
    });

    expect(getThreadsWithNextPageToken).toHaveBeenCalledWith(
      expect.objectContaining({
        labelIds: ["Label_123", GmailLabel.INBOX],
      }),
    );
  });

  it("uses Gmail metadata format for list requests", async () => {
    vi.spyOn(
      gmailThreadModule,
      "getThreadsWithNextPageToken",
    ).mockResolvedValue({
      threads: [{ id: "thread-1" }],
      nextPageToken: undefined,
    });
    const getThreadsBatch = vi
      .spyOn(gmailThreadModule, "getThreadsBatch")
      .mockResolvedValue([]);
    const provider = new GmailProvider({
      context: {
        _options: {
          auth: { credentials: { access_token: "access-token" } },
        },
      },
    } as any);

    await provider.getThreadsWithQuery({ messageFormat: "metadata" });

    expect(getThreadsBatch).toHaveBeenCalledWith(
      ["thread-1"],
      "access-token",
      expect.anything(),
      { format: "metadata" },
    );
  });
});

describe("GmailProvider.searchThreads", () => {
  it("passes the free-text query through unscoped", async () => {
    const getThreadsWithNextPageToken = vi
      .spyOn(gmailThreadModule, "getThreadsWithNextPageToken")
      .mockResolvedValue({ threads: [], nextPageToken: undefined });
    vi.spyOn(gmailThreadModule, "getThreadsBatch").mockResolvedValue([]);
    const provider = new GmailProvider({
      context: {
        _options: {
          auth: { credentials: { access_token: "access-token" } },
        },
      },
    } as any);

    await provider.searchThreads({ query: "invoice from:billing@example.com" });

    expect(getThreadsWithNextPageToken).toHaveBeenCalledWith(
      expect.objectContaining({
        q: "invoice from:billing@example.com",
        labelIds: [],
        includeSpamTrash: false,
      }),
    );
  });

  it("includes spam when the search is scoped to that folder", async () => {
    const getThreadsWithNextPageToken = vi
      .spyOn(gmailThreadModule, "getThreadsWithNextPageToken")
      .mockResolvedValue({ threads: [], nextPageToken: undefined });
    vi.spyOn(gmailThreadModule, "getThreadsBatch").mockResolvedValue([]);
    const provider = new GmailProvider({
      context: {
        _options: {
          auth: { credentials: { access_token: "access-token" } },
        },
      },
    } as any);

    await provider.searchThreads({
      query: "invoice",
      folder: "spam",
      includeSpamTrash: true,
    });

    expect(getThreadsWithNextPageToken).toHaveBeenCalledWith(
      expect.objectContaining({
        q: "invoice",
        labelIds: [GmailLabel.SPAM],
        includeSpamTrash: true,
      }),
    );
  });

  it("includes trash when the query itself names that folder", async () => {
    const getThreadsWithNextPageToken = vi
      .spyOn(gmailThreadModule, "getThreadsWithNextPageToken")
      .mockResolvedValue({ threads: [], nextPageToken: undefined });
    vi.spyOn(gmailThreadModule, "getThreadsBatch").mockResolvedValue([]);
    const provider = new GmailProvider({
      context: {
        _options: {
          auth: { credentials: { access_token: "access-token" } },
        },
      },
    } as any);

    await provider.searchThreads({ query: "invoice in:trash" });

    expect(getThreadsWithNextPageToken).toHaveBeenCalledWith(
      expect.objectContaining({
        q: "invoice in:trash",
        labelIds: [],
        includeSpamTrash: true,
      }),
    );
  });
});

describe("GmailProvider.createDraft", () => {
  it("creates a threaded reply draft that already carries its Cc and Bcc", async () => {
    const create = vi.fn().mockResolvedValue({ data: { id: "draft-1" } });
    const provider = new GmailProvider({
      context: { _options: {} },
      users: { drafts: { create } },
    } as any);
    vi.spyOn(provider, "getMessage").mockResolvedValue(
      createParsedMessage({
        id: "parent-1",
        internalDate: "1000",
        threadId: "thread-1",
        headers: { "message-id": "<parent@example.com>" },
      }),
    );

    await provider.createDraft({
      to: "recipient@example.com",
      cc: "copied@example.com",
      bcc: "hidden@example.com",
      subject: "Re: Example",
      messageHtml: "<p>Example</p>",
      replyToMessageId: "parent-1",
    });

    const upload = create.mock.calls[0]?.[0];
    expect(upload.requestBody).toEqual({ message: { threadId: "thread-1" } });
    const mime = await readStream(upload.media.body);
    expect(mime).toContain("To: recipient@example.com");
    expect(mime).toContain("Cc: copied@example.com");
    expect(mime).toContain("Bcc: hidden@example.com");
    expect(mime).toContain("In-Reply-To: <parent@example.com>");
  });
});

describe("GmailProvider.updateDraft", () => {
  it("does not write a draft that has been sent or deleted", async () => {
    const update = vi.fn();
    const provider = new GmailProvider({
      context: { _options: {} },
      users: { drafts: { update } },
    } as any);
    gmailDraftMock.getDraft.mockResolvedValueOnce(null);
    await expect(
      provider.updateDraft("draft-1", { messageHtml: "<p>Edit</p>" }),
    ).rejects.toBeInstanceOf(DraftNotFoundError);
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    true,
    false,
  ])("preserves attachments and inline images (explicit disposition: %s)", async (explicitDisposition) => {
    const update = vi.fn().mockResolvedValue({ data: {} });
    const get = vi.fn().mockResolvedValue({
      data: { data: Buffer.from("attachment bytes").toString("base64url") },
    });
    const client = new gmail_v1.Gmail({});
    client.users.drafts.update = update;
    client.users.messages.attachments.get = get;
    const provider = new GmailProvider(client);
    gmailDraftMock.getDraft.mockResolvedValueOnce({
      ...createParsedMessage({
        id: "draft-message-1",
        internalDate: "1000",
        headers: { from: "alias@example.com" },
      }),
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          {
            mimeType: "text/html",
            body: { data: "PHA-T2xkPC9wPg" },
            headers: [{ name: "Content-ID", value: "<body@example.com>" }],
          },
          {
            mimeType: "application/pdf",
            filename: "report.pdf",
            body: { attachmentId: "file-1" },
            headers: [{ name: "Content-Disposition", value: "attachment" }],
          },
          {
            mimeType: "image/png",
            filename: "logo.png",
            body: { data: Buffer.from("inline bytes").toString("base64url") },
            headers: [
              ...(explicitDisposition
                ? [{ name: "Content-Disposition", value: "inline" }]
                : []),
              { name: "Content-ID", value: "<logo@example.com>" },
            ],
          },
        ],
      },
    });

    await provider.updateDraft("r-123", {
      messageHtml: '<p>Edited</p><img src="cid:logo@example.com">',
    });

    const upload = update.mock.calls[0][0];
    expect(upload.media.mimeType).toBe("message/rfc822");
    const mime = await readStream(upload.media.body);
    expect(mime).toContain("From: alias@example.com");
    expect(mime).toContain("filename=report.pdf");
    expect(mime).toContain(Buffer.from("attachment bytes").toString("base64"));
    expect(mime).toContain("Content-ID: <logo@example.com>");
    expect(mime).toContain("Content-Disposition: inline;");
    expect(mime).not.toContain("Content-ID: <body@example.com>");
    expect(mime).toContain(Buffer.from("inline bytes").toString("base64"));
    expect(get).toHaveBeenCalledWith({
      userId: "me",
      messageId: "draft-message-1",
      id: "file-1",
    });
  });

  it("does not replace a draft when attachment bytes cannot be loaded", async () => {
    const update = vi.fn();
    const get = vi.fn().mockResolvedValue({ data: {} });
    const client = new gmail_v1.Gmail({});
    client.users.drafts.update = update;
    client.users.messages.attachments.get = get;
    const provider = new GmailProvider(client);
    gmailDraftMock.getDraft.mockResolvedValueOnce({
      ...createParsedMessage({ id: "draft-message-1", internalDate: "1000" }),
      payload: {
        mimeType: "multipart/mixed",
        parts: [
          {
            mimeType: "application/pdf",
            filename: "report.pdf",
            body: { attachmentId: "file-1" },
          },
        ],
      },
    });

    await expect(
      provider.updateDraft("r-123", { messageHtml: "<p>Edited</p>" }),
    ).rejects.toThrow("Missing Gmail attachment data");
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps Gmail threading metadata and MIME-encodes non-ASCII subjects", async () => {
    const update = vi.fn().mockResolvedValue({ data: {} });
    const provider = new GmailProvider({
      context: { _options: {} },
      users: { drafts: { update } },
    } as any);
    const subject = "Re: ok but you NEED to share your secrets 👀🔍";

    gmailDraftMock.getDraft.mockResolvedValueOnce(
      createParsedMessage({
        id: "draft-message-1",
        internalDate: "1000",
        threadId: "thread-special",
        subject,
        labelIds: [GmailLabel.DRAFT],
        headers: {
          to: "sender@example.com",
          cc: "old-cc@example.com",
          bcc: "old-bcc@example.com",
          subject,
          "in-reply-to": "<original@example.com>",
          references: "<root@example.com> <original@example.com>",
        },
      }),
    );

    await provider.updateDraft("r-123", {
      subject,
      messageHtml: "<p>Edited response.</p>",
      to: "updated@example.com",
      cc: "",
      bcc: "",
    });

    const upload = update.mock.calls[0]?.[0];
    expect(upload).toMatchObject({
      userId: "me",
      id: "r-123",
      requestBody: { message: { threadId: "thread-special" } },
    });
    const decodedMessage = await readStream(upload.media.body);

    expect(decodedMessage).toContain("Subject: =?UTF-8?");
    expect(decodedMessage).toContain("In-Reply-To: <original@example.com>");
    expect(decodedMessage).toContain(
      "References: <root@example.com> <original@example.com>",
    );
    expect(decodedMessage).toContain("Edited response.");
    expect(decodedMessage).toContain("To: updated@example.com");
    expect(decodedMessage).not.toMatch(/^Cc:/im);
    expect(decodedMessage).not.toMatch(/^Bcc:/im);
    expect(decodedMessage).not.toContain("old-cc@example.com");
    expect(decodedMessage).not.toContain("old-bcc@example.com");
    expect(decodedMessage).not.toContain("To: sender@example.com");
  });
});

describe("GmailProvider.getLabels", () => {
  it("returns visible user labels by default", async () => {
    vi.spyOn(gmailLabelModule, "getLabels").mockResolvedValue([
      {
        id: "label-visible",
        name: "Visible",
        type: "user",
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
      },
      {
        id: "label-hidden",
        name: "Hidden",
        type: "user",
        labelListVisibility: "labelHide",
        messageListVisibility: "show",
      },
      {
        id: "SYSTEM",
        name: "Inbox",
        type: "system",
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
      },
    ] as any);

    const provider = new GmailProvider({} as any);

    await expect(provider.getLabels()).resolves.toEqual([
      {
        id: "label-visible",
        name: "Visible",
        type: "user",
        threadsTotal: undefined,
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
      },
    ]);
  });

  it("can include hidden user labels for hidden-aware callers", async () => {
    vi.spyOn(gmailLabelModule, "getLabels").mockResolvedValue([
      {
        id: "label-visible",
        name: "Visible",
        type: "user",
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
      },
      {
        id: "label-hidden",
        name: "Hidden",
        type: "user",
        labelListVisibility: "labelHide",
        messageListVisibility: "show",
      },
    ] as any);

    const provider = new GmailProvider({} as any);

    await expect(provider.getLabels({ includeHidden: true })).resolves.toEqual([
      {
        id: "label-visible",
        name: "Visible",
        type: "user",
        threadsTotal: undefined,
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
      },
      {
        id: "label-hidden",
        name: "Hidden",
        type: "user",
        threadsTotal: undefined,
        labelListVisibility: "labelHide",
        messageListVisibility: "show",
      },
    ]);
  });
});

describe("GmailProvider.deleteLabel", () => {
  it("treats an already-deleted label as success", async () => {
    const deleteLabel = vi.fn().mockRejectedValue(
      Object.assign(new Error("Label not found"), {
        code: 404,
      }),
    );
    const provider = new GmailProvider({
      users: { labels: { delete: deleteLabel } },
    } as any);

    await expect(provider.deleteLabel("label-1")).resolves.toBeUndefined();
    expect(deleteLabel).toHaveBeenCalledWith({
      userId: "me",
      id: "label-1",
    });
  });
});

describe("GmailProvider.updateLabel", () => {
  it("updates a label name and Gmail color in one request", async () => {
    const patch = vi.fn().mockResolvedValue({ data: {} });
    const provider = new GmailProvider({
      users: { labels: { patch } },
    } as any);

    await provider.updateLabel("label-1", {
      name: "Receipts",
      color: {
        backgroundColor: "#e66550",
        textColor: "#000000",
      },
    });

    expect(patch).toHaveBeenCalledWith({
      userId: "me",
      id: "label-1",
      requestBody: {
        name: "Receipts",
        color: {
          backgroundColor: "#e66550",
          textColor: "#000000",
        },
      },
    });
  });
});

describe("GmailProvider.searchContacts", () => {
  it("skips People API lookups during Google OAuth emulation", async () => {
    const oauth = await import("@/utils/gmail/oauth");
    vi.mocked(oauth.isGoogleOauthEmulationEnabled).mockReturnValue(true);
    const provider = new GmailProvider({} as never);

    await expect(provider.searchContacts("ada")).resolves.toEqual([]);
  });
});

function createThread(messages: ParsedMessage[]): EmailThread {
  return {
    id: "thread-1",
    messages,
    snippet: "snippet",
  };
}

function createParsedMessage({
  id,
  internalDate,
  threadId = "thread-1",
  labelIds,
  subject = "Subject",
  headers,
}: {
  id: string;
  internalDate: string;
  threadId?: string;
  labelIds?: string[];
  subject?: string;
  headers?: Partial<ParsedMessage["headers"]>;
}): ParsedMessage {
  return {
    id,
    threadId,
    labelIds,
    snippet: "",
    historyId: "history-1",
    inline: [],
    headers: {
      subject,
      from: "sender@example.com",
      to: "recipient@example.com",
      date: "Mon, 01 Jan 2026 00:00:00 +0000",
      ...headers,
    },
    subject,
    date: "Mon, 01 Jan 2026 00:00:00 +0000",
    internalDate,
    textPlain: "",
    textHtml: "",
  };
}

function createGmailClient(
  messages: Partial<gmail_v1.Gmail["users"]["messages"]>,
) {
  return { users: { messages } } as unknown as gmail_v1.Gmail;
}

async function readStream(stream: AsyncIterable<Buffer | string>) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
}

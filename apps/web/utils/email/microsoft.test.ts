import type { Message } from "@microsoft/microsoft-graph-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as outlookMessageModule from "@/utils/outlook/message";
import * as outlookLabelModule from "@/utils/outlook/label";
import { createTestLogger } from "@/__tests__/helpers";
import { getThreadParticipantNames } from "@/app/(app)/[emailAccountId]/mail/thread-participants";
import { DraftNotFoundError } from "@/utils/error";
import { OutlookProvider } from "./microsoft";
import { resolveOutlookFolderId } from "@/utils/outlook/search-scope";
import { FOLDER_SEPARATOR } from "@/utils/outlook/folders";

const { envMock, outlookMailMock, getFolderIdsMock } = vi.hoisted(() => ({
  envMock: {
    NEXT_PUBLIC_AUTO_DRAFT_DISABLED: false,
    EMAIL_ENCRYPT_SECRET: "test-encrypt-secret",
    EMAIL_ENCRYPT_SALT: "test-encrypt-salt",
  },
  outlookMailMock: {
    draftEmail: vi.fn().mockResolvedValue({ id: "draft-1" }),
    forwardEmail: vi.fn(),
    replyToEmail: vi.fn(),
    sendEmailWithPlainText: vi.fn(),
    sendEmailWithHtml: vi.fn(),
  },
  getFolderIdsMock: vi.fn().mockResolvedValue({
    inbox: "inbox-folder-id",
    archive: "archive-folder-id",
    drafts: "drafts-folder-id",
    deleteditems: "trash-folder-id",
    junkemail: "spam-folder-id",
    sentitems: "sent-folder-id",
  }),
}));

vi.mock("@/env", () => ({
  env: envMock,
}));

vi.mock("@/utils/outlook/mail", () => outlookMailMock);
vi.mock("@/utils/outlook/oauth", () => ({
  isMicrosoftEmulationEnabled: vi.fn(() => false),
}));

vi.mock("@/utils/outlook/message", async () => {
  const actual = await vi.importActual<
    typeof import("@/utils/outlook/message")
  >("@/utils/outlook/message");

  return {
    ...actual,
    getFolderIds: getFolderIdsMock,
  };
});

afterEach(() => {
  vi.useRealTimers();
  envMock.NEXT_PUBLIC_AUTO_DRAFT_DISABLED = false;
  vi.clearAllMocks();
  outlookMailMock.draftEmail.mockResolvedValue({ id: "draft-1" });
  getFolderIdsMock.mockResolvedValue({
    inbox: "inbox-folder-id",
    archive: "archive-folder-id",
    drafts: "drafts-folder-id",
    deleteditems: "trash-folder-id",
    junkemail: "spam-folder-id",
    sentitems: "sent-folder-id",
  });
});

describe("OutlookProvider.getAttachment", () => {
  it.each([
    ["sample.mp3", "audio/mpeg", undefined],
    ["sample.mp4", "video/mp4", ""],
  ])("downloads %s larger than 4 MiB when Graph omits contentBytes", async (name, contentType, contentBytes) => {
    const content = Buffer.alloc(5 * 1024 * 1024 + 17, 0xa5);
    const request = {
      options: vi.fn().mockReturnThis(),
      responseType: vi.fn().mockReturnThis(),
      get: vi
        .fn()
        .mockResolvedValueOnce({ name, contentType, contentBytes })
        .mockResolvedValueOnce(new Response(content)),
    };
    const api = vi.fn(() => request);
    const client = {
      getClient: () => ({ api }),
    } as unknown as ConstructorParameters<typeof OutlookProvider>[0];
    const provider = new OutlookProvider(client, createTestLogger());

    const attachment = await provider.getAttachment("message/+", "file/=");

    expect(Buffer.from(attachment.data, "base64").equals(content)).toBe(true);
    expect(attachment.size).toBe(content.length);
    expect(api).toHaveBeenCalledWith(
      "/me/messages/message%2F%2B/attachments/file%2F%3D/$value",
    );
    expect(request.responseType).toHaveBeenCalledWith("raw");
  });
});

describe("OutlookProvider.countMessages", () => {
  it.each([
    0, 7, 47,
  ])("returns exact folder count %s independently of page size", async (count) => {
    const client = createMockOutlookClient([], {
      responsesByApiPath: {
        "/me/mailFolders/marketing-folder/messages": {
          value: count ? [createMessage({ id: "one-message" })] : [],
          "@odata.count": count,
          "@odata.nextLink":
            "https://graph.microsoft.com/v1.0/me/messages?$skip=1",
        },
      },
    });
    const provider = new OutlookProvider(client, createTestLogger());
    const getLabels = vi.spyOn(provider, "getLabels");
    await expect(
      provider.countMessages({ folderId: "marketing-folder" }),
    ).resolves.toBe(count);
    expect(getLabels).not.toHaveBeenCalled();
    expect(client.getRequestLog()).toEqual([
      {
        apiPath: "/me/mailFolders/marketing-folder/messages",
        filter: undefined,
        search: undefined,
      },
    ]);
    expect(client.getCountLog()).toEqual([true]);
    expect(client.getSelectLog()).toEqual(["id"]);
  });

  it("counts category membership across folders using an escaped canonical category name", async () => {
    const client = createMockOutlookClient([], {
      responsesByApiPath: { "/me/messages": { value: [], "@odata.count": 37 } },
    });
    const provider = new OutlookProvider(client, createTestLogger());
    vi.spyOn(provider, "getLabels").mockResolvedValue([
      { id: "category-1", name: "Marketing's", type: "user" },
    ]);
    await expect(
      provider.countMessages({ labelId: "category-1" }),
    ).resolves.toBe(37);
    expect(client.getRequestLog()).toEqual([
      {
        apiPath: "/me/messages",
        filter: "categories/any(c:c eq 'Marketing''s')",
        search: undefined,
      },
    ]);
  });

  it("intersects folder and category scopes", async () => {
    const client = createMockOutlookClient([], {
      responsesByApiPath: {
        "/me/mailFolders/folder-1/messages": { value: [], "@odata.count": 3 },
      },
    });
    const provider = new OutlookProvider(client, createTestLogger());
    vi.spyOn(provider, "getLabels").mockResolvedValue([
      { id: "category-1", name: "Marketing", type: "user" },
    ]);
    await expect(
      provider.countMessages({ folderId: "folder-1", labelId: "marketing" }),
    ).resolves.toBe(3);
    expect(client.getRequestLog()[0]).toMatchObject({
      apiPath: "/me/mailFolders/folder-1/messages",
      filter: "categories/any(c:c eq 'Marketing')",
    });
  });

  it("rejects an unknown category instead of counting the whole mailbox", async () => {
    const client = createMockOutlookClient([]);
    const provider = new OutlookProvider(client, createTestLogger());
    vi.spyOn(provider, "getLabels").mockResolvedValue([]);
    await expect(
      provider.countMessages({ labelId: "missing" }),
    ).rejects.toThrow("category not found");
    expect(client.getRequestLog()).toEqual([]);
  });

  it.each([
    undefined,
    -1,
    1.5,
  ])("rejects missing or invalid counts (%s) rather than using page length", async (count) => {
    const client = createMockOutlookClient([], {
      responsesByApiPath: {
        "/me/messages": {
          value: [createMessage({ id: "one-message" })],
          "@odata.count": count,
        },
      },
    });
    const provider = new OutlookProvider(client, createTestLogger());
    await expect(provider.countMessages({})).rejects.toThrow(
      "exact message count",
    );
  });
});

describe("OutlookProvider.searchMessages", () => {
  it.each([
    ["sent", "sentitems", "sent-folder-id", false, "SENT"],
    ["drafts", "drafts", "drafts-folder-id", true, "DRAFT"],
    ["spam", "junkemail", "spam-folder-id", false, "SPAM"],
    ["trash", "deleteditems", "trash-folder-id", false, "TRASH"],
  ] as const)("queries the Graph %s folder and preserves its roles", async (mailbox, folder, folderID, isDraft, role) => {
    const client = createMockOutlookClient(
      [createMessage({ id: "hit", parentFolderId: folderID, isDraft })],
      {
        folderIdCache: {
          inbox: "inbox-folder-id",
          sentitems: "sent-folder-id",
          drafts: "drafts-folder-id",
          junkemail: "spam-folder-id",
          deleteditems: "trash-folder-id",
        },
        categoryMapCache: new Map(),
      },
    );
    const provider = new OutlookProvider(client, createTestLogger());
    const result = await provider.searchMessages({
      query: "",
      mailboxSearch: { mailbox },
    });
    expect(client.getRequestLog()).toContainEqual(
      expect.objectContaining({
        apiPath: `/me/mailFolders/${folder}/messages`,
        search: undefined,
        filter: undefined,
      }),
    );
    expect(result.messages[0]?.labelIds).toContain(role);
  });

  it("forwards an explicit folderId on every page without resolving it as a category", async () => {
    const nextPageToken =
      "https://graph.microsoft.com/v1.0/me/mailFolders/newsletter-folder/messages?$skip=20";
    const client = createMockOutlookClient([], {
      categoryMapCache: new Map(),
      folderIdCache: { inbox: "inbox-folder-id" },
      responsesByApiPath: {
        "/me/mailFolders/newsletter-folder/messages": {
          value: [
            createMessage({
              id: "first",
              parentFolderId: "newsletter-folder",
              isRead: false,
            }),
          ],
          "@odata.nextLink": nextPageToken,
        },
        [nextPageToken]: {
          value: [
            createMessage({
              id: "second",
              parentFolderId: "newsletter-folder",
              isRead: false,
            }),
            createMessage({
              id: "outside",
              parentFolderId: "inbox-folder-id",
              isRead: false,
              categories: ["Newsletter"],
            }),
          ],
        },
      },
    });
    const provider = new OutlookProvider(client, createTestLogger());
    const getFolders = vi
      .spyOn(provider, "getFolders")
      .mockRejectedValue(new Error("Should not resolve an ID"));
    const first = await provider.searchMessages({
      query: "",
      folderId: "newsletter-folder",
      readState: "unread",
    });
    expect(first.messages.map(({ id }) => id)).toEqual(["first"]);
    expect(first.nextPageToken).toBe(nextPageToken);
    const last = await provider.searchMessages({
      query: "",
      folderId: "newsletter-folder",
      readState: "unread",
      pageToken: first.nextPageToken,
    });
    expect(last.messages.map(({ id }) => id)).toEqual(["second"]);
    expect(last.nextPageToken).toBeUndefined();
    expect(getFolders).not.toHaveBeenCalled();
    expect(client.getRequestLog()).toContainEqual({
      apiPath: "/me/mailFolders/newsletter-folder/messages",
      search: undefined,
      filter: "isRead eq false",
    });
  });

  it("resolves a nested folder and searches its messages without a category filter", async () => {
    const message = createMessage({
      id: "matching-message",
      parentFolderId: "nested-folder",
    });
    const client = createMockOutlookClient([message]);
    const provider = new OutlookProvider(client, createTestLogger());
    vi.spyOn(provider, "getFolders").mockResolvedValue([
      {
        id: "parent",
        displayName: "Parent",
        childFolders: [
          { id: "nested-folder", displayName: "Receipts", childFolders: [] },
        ],
      },
    ]);
    vi.spyOn(provider, "getLabels").mockResolvedValue([]);

    const result = await provider.searchMessages({
      query: "invoice",
      folderId: await resolveOutlookFolderId({
        emailProvider: provider,
        folderName: "receipts",
      }),
    });

    expect(result.messages.map((message) => message.id)).toEqual([
      "matching-message",
    ]);
    expect(client.getRequestLog()).toContainEqual({
      apiPath: "/me/mailFolders/nested-folder/messages",
      search: '"invoice"',
      filter: undefined,
    });
  });

  it("resolves a full folder path when leaf names are duplicated", async () => {
    const query = vi
      .spyOn(outlookMessageModule, "queryBatchMessages")
      .mockResolvedValue({ messages: [] });
    const provider = new OutlookProvider(
      createMockOutlookClient([]),
      createTestLogger(),
    );
    vi.spyOn(provider, "getFolders").mockResolvedValue([
      {
        id: "parent",
        displayName: "Parent",
        childFolders: [
          { id: "nested", displayName: "Receipts", childFolders: [] },
        ],
      },
      { id: "root", displayName: "Receipts", childFolders: [] },
    ]);
    vi.spyOn(provider, "getLabels").mockResolvedValue([]);
    await provider.searchMessages({
      query: "",
      folderId: await resolveOutlookFolderId({
        emailProvider: provider,
        folderName: `Parent${FOLDER_SEPARATOR}Receipts`,
      }),
    });
    expect(query).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ folderId: "nested", categoryNames: [] }),
      expect.anything(),
    );
    query.mockRestore();
  });

  it("preserves categories as category filters", async () => {
    const query = vi
      .spyOn(outlookMessageModule, "queryBatchMessages")
      .mockResolvedValueOnce({ messages: [] });
    const provider = new OutlookProvider(
      createMockOutlookClient([]),
      createTestLogger(),
    );
    vi.spyOn(provider, "getFolders").mockResolvedValue([]);
    vi.spyOn(provider, "getLabels").mockResolvedValue([
      { id: "category-1", name: "Receipts", type: "user" },
    ]);

    await provider.searchMessages({ query: "", labelName: "receipts" });

    expect(query).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        categoryNames: ["Receipts"],
        folderId: undefined,
      }),
      expect.anything(),
    );
    query.mockRestore();
  });

  it("rejects ambiguous names and unknown scopes before searching", async () => {
    const query = vi.spyOn(outlookMessageModule, "queryBatchMessages");
    const provider = new OutlookProvider(
      createMockOutlookClient([]),
      createTestLogger(),
    );
    vi.spyOn(provider, "getFolders").mockResolvedValue([
      { id: "folder-1", displayName: "Receipts", childFolders: [] },
      { id: "folder-2", displayName: "Receipts", childFolders: [] },
    ]);
    vi.spyOn(provider, "getLabels").mockResolvedValue([]);

    await expect(
      resolveOutlookFolderId({
        emailProvider: provider,
        folderName: "Receipts",
      }),
    ).rejects.toThrow("ambiguous");
    await expect(
      resolveOutlookFolderId({
        emailProvider: provider,
        folderName: "Missing",
      }),
    ).rejects.toThrow("not found");
    expect(query).not.toHaveBeenCalled();
    query.mockRestore();
  });

  it("accepts an exact folder ID when folder and category names collide", async () => {
    const query = vi
      .spyOn(outlookMessageModule, "queryBatchMessages")
      .mockResolvedValue({ messages: [] });
    const provider = new OutlookProvider(
      createMockOutlookClient([]),
      createTestLogger(),
    );
    vi.spyOn(provider, "getFolders").mockResolvedValue([
      { id: "folder-1", displayName: "Receipts", childFolders: [] },
    ]);
    vi.spyOn(provider, "getLabels").mockResolvedValue([
      { id: "category-1", name: "Receipts", type: "user" },
    ]);

    await provider.searchMessages({ query: "", labelName: "Receipts" });
    expect(query).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        folderId: undefined,
        categoryNames: ["Receipts"],
      }),
      expect.anything(),
    );
    vi.spyOn(provider, "getLabels").mockRejectedValue(
      new Error("Categories unavailable"),
    );
    await provider.searchMessages({ query: "", folderId: "folder-1" });
    expect(query).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ folderId: "folder-1", categoryNames: [] }),
      expect.anything(),
    );
    query.mockRestore();
  });
});

describe("OutlookProvider.updateDraft", () => {
  it("does not write a draft that has been sent or deleted", async () => {
    const patch = vi.fn();
    const client = createMockOutlookClient([]);
    client.getClient = () => ({ api: () => ({ patch }) });
    const provider = new OutlookProvider(client, createTestLogger());
    vi.spyOn(provider, "getDraftReferenceForMessage").mockResolvedValue(null);
    await expect(
      provider.updateDraft("draft-1", { messageHtml: "<p>Edit</p>" }),
    ).rejects.toBeInstanceOf(DraftNotFoundError);
    expect(patch).not.toHaveBeenCalled();
  });

  it("does not update a message when the Drafts folder cannot be verified", async () => {
    getFolderIdsMock.mockResolvedValueOnce({});
    const patch = vi.fn();
    const client = createMockOutlookClient([]);
    client.getClient = () => ({
      api: () => ({
        get: async () => ({
          id: "message-1",
          parentFolderId: "sent-folder-id",
          isDraft: false,
        }),
        patch,
      }),
    });
    const provider = new OutlookProvider(client, createTestLogger());
    await expect(
      provider.updateDraft("message-1", { messageHtml: "<p>Edit</p>" }),
    ).rejects.toBeInstanceOf(DraftNotFoundError);
    expect(patch).not.toHaveBeenCalled();
  });

  it("leaves the draft's attachments alone when updating its text", async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const patch = vi.fn().mockResolvedValue({});
    const api = vi.fn();
    const request = {
      header: () => request,
      select: () => request,
      get: vi.fn(),
      patch,
      delete: remove,
    };
    api.mockReturnValue(request);
    const provider = new OutlookProvider(
      { getClient: () => ({ api }) } as never,
      createTestLogger(),
    );
    vi.spyOn(provider, "getDraftReferenceForMessage").mockResolvedValue({
      id: "draft-1",
      version: "v1",
    });
    await provider.updateDraft("draft-1", { messageHtml: "<p>Changed</p>" });
    expect(patch).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalledWith(
      expect.stringContaining("/attachments"),
    );
  });

  it("clears draft fields and updates recipients", async () => {
    const patch = vi.fn().mockResolvedValue({});
    const header = vi.fn().mockReturnValue({ patch });
    const client = createMockOutlookClient([]);
    client.getClient = () => ({ api: () => ({ header, patch }) });
    const provider = new OutlookProvider(client, createTestLogger());
    vi.spyOn(provider, "getDraftReferenceForMessage").mockResolvedValue({
      id: "draft-1",
      version: 'W/"version-1"',
    });
    await provider.updateDraft("draft-1", {
      messageHtml: "",
      subject: "",
      to: "person@example.com",
      cc: "",
      bcc: "",
    });
    expect(header).toHaveBeenCalledWith("If-Match", 'W/"version-1"');
    expect(patch).toHaveBeenCalledWith({
      body: { contentType: "html", content: "" },
      subject: "",
      toRecipients: [{ emailAddress: { address: "person@example.com" } }],
      ccRecipients: [],
      bccRecipients: [],
    });
  });
});

describe("OutlookProvider.sendEmail", () => {
  it("returns the immutable provider message ID", async () => {
    outlookMailMock.sendEmailWithPlainText.mockResolvedValueOnce({
      id: "sent-message-1",
    });
    const provider = new OutlookProvider(
      createMockOutlookClient([]),
      createTestLogger(),
    );

    await expect(
      provider.sendEmail({
        to: "recipient@example.com",
        subject: "Subject",
        messageText: "Message",
      }),
    ).resolves.toEqual({ messageId: "sent-message-1" });
  });

  it("fails when the provider omits the message ID", async () => {
    outlookMailMock.sendEmailWithPlainText.mockResolvedValueOnce({});
    const provider = new OutlookProvider(
      createMockOutlookClient([]),
      createTestLogger(),
    );

    await expect(
      provider.sendEmail({
        to: "recipient@example.com",
        subject: "Subject",
        messageText: "Message",
      }),
    ).rejects.toThrow("Provider did not return a sent message ID");
  });
});

describe("OutlookProvider.getThread", () => {
  it("returns messages chronologically while using the newest snippet", async () => {
    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "newest",
          receivedDateTime: "2026-01-02T00:00:00.000Z",
          bodyPreview: "Newest preview",
        }),
        createMessage({
          id: "oldest",
          receivedDateTime: "2026-01-01T00:00:00.000Z",
          bodyPreview: "Oldest preview",
        }),
      ]),
    );

    const thread = await provider.getThread("thread-1");

    expect(thread.messages.map((message) => message.id)).toEqual([
      "oldest",
      "newest",
    ]);
    expect(thread.snippet).toBe("Newest preview");
  });

  it("excludes drafts by default", async () => {
    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({ id: "received-message" }),
        createMessage({
          id: "draft-reply",
          isDraft: true,
          parentFolderId: "drafts-folder-id",
          receivedDateTime: undefined,
        }),
      ]),
      createTestLogger(),
    );

    const thread = await provider.getThread("thread-1");

    expect(thread.messages.map((message) => message.id)).toEqual([
      "received-message",
    ]);
  });

  it("includes drafts when requested", async () => {
    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({ id: "received-message" }),
        createMessage({
          id: "draft-reply",
          isDraft: true,
          parentFolderId: "drafts-folder-id",
          receivedDateTime: undefined,
        }),
      ]),
      createTestLogger(),
    );

    const thread = await provider.getThread("thread-1", {
      includeDrafts: true,
    });

    expect(thread.messages.map((message) => message.id)).toEqual([
      "received-message",
      "draft-reply",
    ]);
    expect(thread.messages.at(-1)?.labelIds).toContain("DRAFT");
  });
});

describe("OutlookProvider.getThreadsWithLabel", () => {
  it("returns messages chronologically while using the newest snippet", async () => {
    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "newest",
          receivedDateTime: "2026-01-02T00:00:00.000Z",
          bodyPreview: "Newest preview",
        }),
        createMessage({
          id: "oldest",
          receivedDateTime: "2026-01-01T00:00:00.000Z",
          bodyPreview: "Oldest preview",
        }),
      ]),
    );
    vi.spyOn(provider, "getLabelById").mockResolvedValue({
      id: "label-1",
      name: "Follow up",
      type: "user",
    });

    const [thread] = await provider.getThreadsWithLabel({
      labelId: "label-1",
    });

    expect(thread?.messages.map((message) => message.id)).toEqual([
      "oldest",
      "newest",
    ]);
    expect(thread?.snippet).toBe("Newest preview");
  });
});

describe("OutlookProvider.getLatestMessageInThread", () => {
  it("uses converted date fallback when receivedDateTime is missing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-24T00:00:00Z"));

    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "older-with-date",
          receivedDateTime: "2026-01-01T00:00:00.000Z",
          isDraft: false,
        }),
        createMessage({
          id: "missing-date",
          receivedDateTime: undefined,
          isDraft: false,
        }),
      ]),
    );

    const getMessageSpy = vi
      .spyOn(provider, "getMessage")
      .mockImplementation(async (id) => ({ id }) as never);

    const latest = await provider.getLatestMessageInThread("thread-1");

    expect(getMessageSpy).toHaveBeenCalledWith("missing-date");
    expect(latest?.id).toBe("missing-date");
  });

  it("finds the latest message across every page of the conversation", async () => {
    const next =
      "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=page2";
    const provider = new OutlookProvider(
      createMockOutlookClient([], {
        responsesByApiPath: {
          "/me/messages": {
            value: [
              createMessage({
                id: "older",
                receivedDateTime: "2026-01-01T00:00:00.000Z",
                isDraft: false,
              }),
            ],
            "@odata.nextLink": next,
          },
          [next]: {
            value: [
              createMessage({
                id: "newest",
                receivedDateTime: "2026-01-02T00:00:00.000Z",
                isDraft: false,
              }),
            ],
          },
        },
      }),
    );
    const getMessageSpy = vi
      .spyOn(provider, "getMessage")
      .mockImplementation(async (id) => ({ id }) as never);

    const latest = await provider.getLatestMessageInThread("thread-1");

    expect(getMessageSpy).toHaveBeenCalledWith("newest");
    expect(latest?.id).toBe("newest");
  });

  it("returns null when all messages are drafts", async () => {
    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "draft-1",
          receivedDateTime: "2026-01-01T00:00:00.000Z",
          isDraft: true,
        }),
        createMessage({
          id: "draft-2",
          receivedDateTime: undefined,
          isDraft: true,
        }),
      ]),
    );

    const latest = await provider.getLatestMessageInThread("thread-1");

    expect(latest).toBeNull();
  });

  it("no-ops draftEmail when auto-drafting is disabled", async () => {
    envMock.NEXT_PUBLIC_AUTO_DRAFT_DISABLED = true;
    const provider = new OutlookProvider(createMockOutlookClient([]));

    const result = await provider.draftEmail(
      {
        id: "message-1",
        threadId: "thread-1",
        labelIds: [],
        snippet: "",
        historyId: "history-1",
        inline: [],
        headers: {
          subject: "Subject",
          from: "sender@example.com",
          to: "recipient@example.com",
          date: "Mon, 01 Jan 2026 00:00:00 +0000",
        },
        subject: "Subject",
        date: "Mon, 01 Jan 2026 00:00:00 +0000",
        internalDate: "1000",
        textPlain: "",
        textHtml: "",
      },
      { content: "Follow up" },
      "user@example.com",
    );

    expect(result).toEqual({ draftId: "" });
    expect(outlookMailMock.draftEmail).not.toHaveBeenCalled();
  });
});

describe("OutlookProvider snapshot mutations", () => {
  it("waits for other started restores before reporting a failed Outlook move", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const failed = Object.assign(new Error("Move failed"), { statusCode: 400 });
    const api = vi.fn((path: string) => ({
      async post() {
        if (path.includes("/one/")) throw failed;
        started.resolve();
        await finish.promise;
      },
    }));
    const provider = new OutlookProvider(
      { getClient: () => ({ api }) } as never,
      createTestLogger(),
    );
    let rejected = false;
    const result = provider.unarchiveMessages(["one", "two"]).catch((error) => {
      rejected = true;
      return error;
    });
    await started.promise;
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(rejected).toBe(false);
    } finally {
      finish.resolve();
    }
    await expect(result).resolves.toBe(failed);
  });

  it.each([
    ["archiveMessages", "archive"],
    ["trashMessages", "deleteditems"],
    ["unarchiveMessages", "inbox"],
    ["untrashMessages", "inbox"],
  ] as const)("%s moves each unique captured message", async (method, destinationId) => {
    const post = vi.fn().mockResolvedValue({});
    const api = vi.fn(() => ({ post }));
    const provider = new OutlookProvider(
      { getClient: () => ({ api }) } as never,
      createTestLogger(),
    );

    await provider[method](["one", "one", "two"]);

    expect(api.mock.calls.map(([path]) => path)).toEqual([
      "/me/messages/one/move",
      "/me/messages/two/move",
    ]);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledWith({ destinationId });
  });

  it.each([
    true,
    false,
  ])("limits concurrent star updates with starred=%s", async (starred) => {
    let active = 0;
    let peakActive = 0;
    const patch = vi.fn(async (_path: string, _payload: unknown) => {
      active++;
      peakActive = Math.max(peakActive, active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      active--;
    });
    const api = vi.fn((path: string) => ({
      patch: (payload: unknown) => patch(path, payload),
    }));
    const provider = new OutlookProvider(
      { getClient: () => ({ api }) } as never,
      createTestLogger(),
    );
    const ids = Array.from({ length: 12 }, (_, index) => `message-${index}`);
    await provider.markMessagesStarredState([...ids, "message-0"], starred);
    expect(patch).toHaveBeenCalledTimes(12);
    expect(patch.mock.calls).toEqual(
      ids.map((id) => [
        `/me/messages/${id}`,
        { flag: { flagStatus: starred ? "flagged" : "notFlagged" } },
      ]),
    );
    expect(peakActive).toBe(4);
  });

  it("patches read state on each unique captured message", async () => {
    const patch = vi.fn().mockResolvedValue({});
    const api = vi.fn(() => ({ patch }));
    const provider = new OutlookProvider(
      { getClient: () => ({ api }) } as never,
      createTestLogger(),
    );

    await provider.markMessagesReadState(["one", "one", "two"], false);

    expect(api.mock.calls.map(([path]) => path)).toEqual([
      "/me/messages/one",
      "/me/messages/two",
    ]);
    expect(patch).toHaveBeenCalledTimes(2);
    expect(patch).toHaveBeenCalledWith({ isRead: false });
  });

  it("archives captured messages when an optional provider label is supplied", async () => {
    const post = vi.fn().mockResolvedValue({});
    const api = vi.fn(() => ({ post }));
    const provider = new OutlookProvider(
      { getClient: () => ({ api }) } as never,
      createTestLogger(),
    );

    await provider.archiveMessages(["message"], "google-only-label");

    expect(api).toHaveBeenCalledWith("/me/messages/message/move");
    expect(post).toHaveBeenCalledWith({ destinationId: "archive" });
  });

  it("treats missing snapshot messages as already applied", async () => {
    const post = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("missing"), { statusCode: 404 }),
      );
    const provider = new OutlookProvider(
      { getClient: () => ({ api: () => ({ post }) }) } as never,
      createTestLogger(),
    );

    await expect(provider.archiveMessages(["gone"])).resolves.toBeUndefined();
  });

  it("propagates non-idempotent provider failures", async () => {
    const failure = Object.assign(new Error("forbidden"), { statusCode: 403 });
    const patch = vi.fn().mockRejectedValue(failure);
    const provider = new OutlookProvider(
      { getClient: () => ({ api: () => ({ patch }) }) } as never,
      createTestLogger(),
    );

    await expect(
      provider.markMessagesReadState(["message"], true),
    ).rejects.toBe(failure);
  });
});

describe("OutlookProvider.removeThreadLabels", () => {
  it("only rewrites messages that carry a removed category", async () => {
    const patch = vi.fn().mockResolvedValue({});
    const messages = [
      { id: "labeled", categories: ["To Reply", "Work"] },
      { id: "other-category", categories: ["Work"] },
      { id: "uncategorized" },
    ];
    const get = vi.fn().mockResolvedValue({ value: messages });
    const api = vi.fn((path: string) => {
      if (path === "/me/messages") {
        return { filter: () => ({ select: () => ({ top: () => ({ get }) }) }) };
      }
      const message = messages.find((m) => path.endsWith(`/${m.id}`));
      const request = {
        select: () => request,
        header: () => request,
        get: async () => message,
        patch: (payload: unknown) => patch(path, payload),
      };
      return request;
    });
    const provider = new OutlookProvider(
      { getClient: () => ({ api }) } as never,
      createTestLogger(),
    );
    vi.spyOn(provider, "getLabels").mockResolvedValue([
      { id: "to-reply-id", name: "To Reply", type: "user" },
    ]);

    await provider.removeThreadLabels("thread-1", ["to-reply-id"]);

    expect(patch.mock.calls).toEqual([
      ["/me/messages/labeled", { categories: ["Work"] }],
    ]);
  });
});

describe("OutlookProvider.prepareMessageReads", () => {
  it("loads the folder IDs before it starts on the categories", async () => {
    const provider = new OutlookProvider({} as never, createTestLogger());
    const calls: string[] = [];
    getFolderIdsMock.mockImplementation(async () => {
      calls.push("folders:start");
      await Promise.resolve();
      calls.push("folders:end");
      return {};
    });
    vi.spyOn(outlookMessageModule, "getCategoryMap").mockImplementation(
      async () => {
        calls.push("categories");
        return new Map();
      },
    );

    await provider.prepareMessageReads();

    expect(calls).toEqual(["folders:start", "folders:end", "categories"]);
    expect(getFolderIdsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { includeDrafts: false },
    );
  });
});

describe("OutlookProvider.getMessagesBatch", () => {
  it("fills the folder and category caches once before fetching", async () => {
    const provider = new OutlookProvider({} as never, createTestLogger());
    const calls: string[] = [];
    getFolderIdsMock.mockImplementation(async () => {
      calls.push("folders");
      return {};
    });
    vi.spyOn(outlookMessageModule, "getCategoryMap").mockImplementation(
      async () => {
        calls.push("categories");
        return new Map();
      },
    );
    vi.spyOn(provider, "getMessage").mockImplementation(async (messageId) => {
      calls.push(`message:${messageId}`);
      return { id: messageId } as never;
    });

    await provider.getMessagesBatch(["a", "b", "c"]);

    expect(calls.slice(0, 2).sort()).toEqual(["categories", "folders"]);
    expect(calls.slice(2).sort()).toEqual([
      "message:a",
      "message:b",
      "message:c",
    ]);
  });

  it("makes no requests for an empty batch", async () => {
    const provider = new OutlookProvider({} as never, createTestLogger());
    const getMessage = vi.spyOn(provider, "getMessage");

    await expect(provider.getMessagesBatch([])).resolves.toEqual([]);

    expect(getFolderIdsMock).not.toHaveBeenCalled();
    expect(getMessage).not.toHaveBeenCalled();
  });

  it("fetches messages with bounded concurrency and keeps input order", async () => {
    const provider = new OutlookProvider({} as never, createTestLogger());
    vi.spyOn(outlookMessageModule, "getCategoryMap").mockResolvedValue(
      new Map(),
    );
    let inFlight = 0;
    let maxInFlight = 0;
    vi.spyOn(provider, "getMessage").mockImplementation(async (messageId) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // The first message finishes last, so a result list built in completion
      // order would not match the input order.
      await new Promise((resolve) =>
        setTimeout(resolve, messageId === "message-0" ? 20 : 1),
      );
      inFlight--;
      return { id: messageId } as never;
    });
    const ids = Array.from({ length: 20 }, (_, index) => `message-${index}`);

    const messages = await provider.getMessagesBatch(ids);

    expect(messages.map((message) => message.id)).toEqual(ids);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(maxInFlight).toBeGreaterThan(1);
  });
});

describe("OutlookProvider.getSentMessageIds", () => {
  it("queries sent items with sentDateTime bounds", async () => {
    const client = createMockOutlookClient([
      createMessage({
        id: "message-1",
        conversationId: "thread-1",
      }),
    ]);
    const provider = new OutlookProvider(client);

    const result = await provider.getSentMessageIds({
      maxResults: 50,
      after: new Date("2026-03-31T12:00:00.000Z"),
      before: new Date("2026-04-30T17:00:00.000Z"),
    });

    expect(client.getRequestLog()).toContainEqual(
      expect.objectContaining({
        apiPath: "/me/mailFolders/sentitems/messages",
        filter:
          "sentDateTime ge 2026-03-31T12:00:00.000Z and sentDateTime le 2026-04-30T17:00:00.000Z",
      }),
    );
    expect(result).toEqual({
      messages: [{ id: "message-1", threadId: "thread-1" }],
      nextPageToken: undefined,
    });
  });
});

describe("OutlookProvider.searchMessages", () => {
  it("uses an exact OData sender filter when fromEmail is provided", async () => {
    getFolderIdsMock.mockResolvedValue({
      inbox: "folder-inbox",
      archive: "folder-archive",
      drafts: "folder-drafts",
      deleteditems: "folder-trash",
      junkemail: "folder-spam",
      sentitems: "folder-sent",
    });

    const client = createMockOutlookClient([
      createMessage({
        id: "message-1",
        conversationId: "thread-1",
        parentFolderId: "folder-inbox",
      }),
    ]);
    const provider = new OutlookProvider(client);

    const result = await provider.searchMessages({
      query: "",
      fromEmail: "sender@example.com",
      maxResults: 20,
    });

    expect(result.messages).toHaveLength(1);
    const senderFilterRequest = client
      .getRequestLog()
      .find(
        (entry: { filter?: string }) =>
          entry.filter === "from/emailAddress/address eq 'sender@example.com'",
      );
    expect(senderFilterRequest).toMatchObject({ apiPath: "/me/messages" });
    // Graph rejects $orderby combined with a sender $filter (InefficientFilter)
    expect(senderFilterRequest?.orderby).toBeUndefined();
  });
});

describe("OutlookProvider reply history", () => {
  // A fake Graph mailbox that answers the way Graph does: a subject search for
  // "from:..." matches nothing, an exact sender filter returns that sender's
  // mail, and a Sent Items participant search returns mail sent to them.
  function createMailbox({
    receivedFrom,
    sentTo,
  }: {
    receivedFrom: Record<string, number>;
    sentTo: string[];
  }) {
    return createMockOutlookClient([], {
      folderIdCache: {
        inbox: "inbox-folder-id",
        sentitems: "sent-folder-id",
        drafts: "drafts-folder-id",
      },
      categoryMapCache: new Map(),
      responsesByApiPath: {
        "/me/messages": ({ filter }) => {
          const sender = filter?.match(
            /^from\/emailAddress\/address eq '(.+)'$/,
          )?.[1];
          const count = sender ? (receivedFrom[sender] ?? 0) : 0;
          return {
            value: Array.from({ length: Math.min(count, 10) }, (_, i) =>
              createMessage({
                id: `received-${i}`,
                parentFolderId: "inbox-folder-id",
              }),
            ),
          };
        },
        "/me/mailFolders/sentitems/messages": ({ search }) => ({
          value: sentTo
            .filter((address) => search?.includes(address.split("@")[0]))
            .map((address, i) => {
              const message = createMessage({
                id: `sent-${i}`,
                parentFolderId: "sent-folder-id",
              });
              message.from = { emailAddress: { address: "me@example.com" } };
              message.toRecipients = [{ emailAddress: { address } }];
              return message;
            }),
        }),
      },
    });
  }

  it("counts the mail a sender has sent, so bulk senders can skip To Reply", async () => {
    const provider = new OutlookProvider(
      createMailbox({ receivedFrom: { "alerts@vendor.com": 50 }, sentTo: [] }),
    );

    await expect(
      provider.countReceivedMessages("alerts@vendor.com", 10),
    ).resolves.toBe(10);
  });

  it("counts across pages when the threshold is larger than one page", async () => {
    const nextLink =
      "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=page-2";
    const page = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) =>
        createMessage({
          id: `${prefix}-${i}`,
          parentFolderId: "inbox-folder-id",
        }),
      );
    const client = createMockOutlookClient([], {
      folderIdCache: { inbox: "inbox-folder-id", drafts: "drafts-folder-id" },
      categoryMapCache: new Map(),
      responsesByApiPath: {
        "/me/messages": {
          value: page("first", 20),
          "@odata.nextLink": nextLink,
        },
        [nextLink]: { value: page("second", 20) },
      },
    });

    await expect(
      new OutlookProvider(client).countReceivedMessages(
        "sender@example.com",
        30,
      ),
    ).resolves.toBe(30);
  });

  it("finds a reply the user sent to the sender", async () => {
    const client = createMailbox({
      receivedFrom: {},
      sentTo: ["bob@example.com"],
    });

    await expect(
      new OutlookProvider(client).checkIfReplySent("bob@example.com"),
    ).resolves.toBe(true);
    // Graph rejects an unquoted property-scoped $search.
    expect(client.getRequestLog()).toContainEqual(
      expect.objectContaining({
        apiPath: "/me/mailFolders/sentitems/messages",
        search: '"participants:\\"bob@example.com\\""',
      }),
    );
  });

  it("keeps searching when the first page only has lookalike addresses", async () => {
    const nextLink =
      "https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages?$skiptoken=page-2";
    const sentMessage = (id: string, address: string) => {
      const message = createMessage({ id, parentFolderId: "sent-folder-id" });
      message.from = { emailAddress: { address: "me@example.com" } };
      message.toRecipients = [{ emailAddress: { address } }];
      return message;
    };
    const client = createMockOutlookClient([], {
      folderIdCache: {
        sentitems: "sent-folder-id",
        drafts: "drafts-folder-id",
      },
      categoryMapCache: new Map(),
      responsesByApiPath: {
        "/me/mailFolders/sentitems/messages": {
          value: [sentMessage("sent-1", "bob@example.com.au")],
          "@odata.nextLink": nextLink,
        },
        [nextLink]: { value: [sentMessage("sent-2", "bob@example.com")] },
      },
    });

    await expect(
      new OutlookProvider(client).checkIfReplySent("bob@example.com"),
    ).resolves.toBe(true);
  });

  it("does not count mail sent to a lookalike address as a reply", async () => {
    const provider = new OutlookProvider(
      createMailbox({ receivedFrom: {}, sentTo: ["bob@example.com.au"] }),
    );

    await expect(provider.checkIfReplySent("bob@example.com")).resolves.toBe(
      false,
    );
  });
});

describe("OutlookProvider.getThreadsWithQuery", () => {
  it("includes Bcc-only sent recipients only when requested", async () => {
    const message = createMessage({
      id: "sent-bcc",
      conversationId: "bcc-thread",
      parentFolderId: "sent-folder-id",
    });
    message.toRecipients = [
      { emailAddress: { address: "other@elsewhere.example" } },
    ];
    message.bccRecipients = [
      { emailAddress: { address: "CONTACT@OUTSIDE.EXAMPLE" } },
    ];
    const client = createMockOutlookClient([], {
      folderIdCache: { sentitems: "sent-folder-id" },
      responsesByApiPath: {
        "/me/mailFolders/sentitems/messages": () => ({ value: [message] }),
      },
    });
    const provider = new OutlookProvider(client);
    const query = { type: "sent", toEmail: "contact@outside.example" };

    expect((await provider.getThreadsWithQuery({ query })).threads).toEqual([]);
    const result = await provider.getThreadsWithQuery({
      query,
      includeBccRecipients: true,
    });
    expect(result.threads.map(({ id }) => id)).toEqual(["bcc-thread"]);
  });

  it("pages domain filters without dropping inbox, unread, or date constraints", async () => {
    const next =
      "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=domain";
    const miss = createMessage({
      id: "miss",
      conversationId: "miss",
      parentFolderId: "inbox-folder-id",
      isRead: false,
    });
    miss.from = { emailAddress: { address: "user@sub.example.com" } };
    const client = createMockOutlookClient([], {
      responsesByApiPath: {
        "/me/messages": { value: [miss], "@odata.nextLink": next },
        [next]: {
          value: [
            createMessage({
              id: "hit",
              conversationId: "hit",
              parentFolderId: "inbox-folder-id",
              isRead: false,
            }),
          ],
        },
      },
    });
    const result = await new OutlookProvider(client).getThreadsWithQuery({
      query: {
        type: "inbox",
        fromEmail: "@example.com",
        isUnread: true,
        before: new Date("2026-02-01"),
      },
      maxResults: 1,
    });
    expect(result.threads.map((thread) => thread.id)).toEqual(["hit"]);
    expect(client.getRequestLog()[0].filter).toContain("parentFolderId eq");
    expect(client.getRequestLog()[0].filter).toContain("isRead eq false");
    expect(client.getRequestLog()[0].filter).toContain("receivedDateTime lt");
    expect(client.getRequestLog()[0].filter).not.toContain("from/emailAddress");
    expect(client.getRequestLog()[1].apiPath).toBe(next);
  });

  it("keeps only mail addressed to the recipient filter in To or Cc", async () => {
    const message = (id: string, to: string, cc?: string) => {
      const result = createMessage({
        id,
        conversationId: id,
        parentFolderId: "inbox-folder-id",
      });
      result.toRecipients = [{ emailAddress: { address: to } }];
      result.ccRecipients = cc ? [{ emailAddress: { address: cc } }] : [];
      return result;
    };
    const client = createMockOutlookClient([], {
      responsesByApiPath: {
        "/me/messages": {
          value: [
            message("to", "security@rakazo.com"),
            message("cc", "me@example.com", "Hello@Rakazo.com"),
            message("other", "me@example.com", "hello@notrakazo.com"),
          ],
        },
      },
    });
    const provider = new OutlookProvider(client);
    const ids = async (toEmail: string) =>
      (
        await provider.getThreadsWithQuery({
          query: { type: "inbox", toEmail },
        })
      ).threads
        .map((thread) => thread.id)
        .sort();
    expect(await ids("@rakazo.com")).toEqual(["cc", "to"]);
    expect(await ids("hello@rakazo.com")).toEqual(["cc"]);
  });

  it("keeps only mail matching the subject and Cc filters, scanned locally", async () => {
    const message = (id: string, subject: string, cc?: string) => {
      const result = createMessage({
        id,
        conversationId: id,
        parentFolderId: "inbox-folder-id",
      });
      result.subject = subject;
      result.toRecipients = [{ emailAddress: { address: "me@example.com" } }];
      result.ccRecipients = cc ? [{ emailAddress: { address: cc } }] : [];
      return result;
    };
    // A fresh client per query: the provider narrows the page it was given.
    const clientFor = () =>
      createMockOutlookClient([], {
        responsesByApiPath: {
          "/me/messages": {
            value: [
              message("hit", "Your Invoice for May", "Billing@Example.org"),
              message("no-cc", "Invoice"),
              message("other", "Lunch", "billing@example.org"),
            ],
          },
        },
      });
    let client = clientFor();
    const ids = async (query: { subject?: string; ccEmail?: string }) => {
      client = clientFor();
      return (
        await new OutlookProvider(client).getThreadsWithQuery({
          query: { type: "inbox", ...query },
        })
      ).threads
        .map((thread) => thread.id)
        .sort();
    };
    expect(await ids({ subject: "invoice" })).toEqual(["hit", "no-cc"]);
    expect(await ids({ ccEmail: "@example.org" })).toEqual(["hit", "other"]);
    expect(
      await ids({ subject: "invoice", ccEmail: "billing@example.org" }),
    ).toEqual(["hit"]);
    expect(client.getRequestLog()[0].filter ?? "").not.toContain("subject");
  });

  it.each([
    undefined,
    ["INBOX"],
  ])("bounds domain scans with local label filters %s", async (labelIds) => {
    const next = (i: number) =>
      `https://graph.microsoft.com/v1.0/me/messages?$skiptoken=domain${i}`;
    const miss = createMessage({
      id: "miss",
      parentFolderId: "inbox-folder-id",
    });
    miss.from = { emailAddress: { address: "user@other.com" } };
    const client = createMockOutlookClient([], {
      responsesByApiPath: {
        ...Object.fromEntries(
          Array.from({ length: 5 }, (_, i) => [
            i ? next(i) : "/me/messages",
            { value: [miss], "@odata.nextLink": next(i + 1) },
          ]),
        ),
      },
    });
    const result = await new OutlookProvider(client).getThreadsWithQuery({
      query: { type: "inbox", fromEmail: "@example.com", labelIds },
    });
    expect(result).toEqual({ threads: [], nextPageToken: next(5) });
    expect(client.getRequestLog()).toHaveLength(5);
  });

  it("searches every folder except junk and deleted items for all mail", async () => {
    const message = (id: string, parentFolderId: string) =>
      createMessage({ id, conversationId: id, parentFolderId });
    const client = createMockOutlookClient([], {
      responsesByApiPath: {
        "/me/messages": {
          value: [
            message("inbox", "inbox-folder-id"),
            message("custom-folder", "custom-folder-id"),
            message("deleted", "trash-folder-id"),
            message("junk", "spam-folder-id"),
          ],
        },
      },
    });

    const result = await new OutlookProvider(client).getThreadsWithQuery({
      query: { type: "all", fromEmail: "sender@example.com" },
    });

    expect(result.threads.map((thread) => thread.id)).toEqual([
      "inbox",
      "custom-folder",
    ]);
    const messagesRequest = client
      .getRequestLog()
      .find((request) => request.apiPath === "/me/messages");
    expect(messagesRequest?.filter).not.toContain("parentFolderId");
  });

  it.each([
    { type: "draft" },
    { labelId: "DRAFT" },
  ])("scopes draft queries to the drafts folder with an uncached folder map: %j", async (query) => {
    getFolderIdsMock.mockImplementation(async (_client, _logger, options) => ({
      inbox: "inbox-folder-id",
      ...(options?.includeDrafts ? { drafts: "drafts-folder-id" } : {}),
    }));
    const client = createMockOutlookClient([]);
    const provider = new OutlookProvider(client);

    await provider.getThreadsWithQuery({ query });

    expect(client.getRequestLog()).toContainEqual(
      expect.objectContaining({
        apiPath: "/me/messages",
        filter: "parentFolderId eq 'drafts-folder-id'",
      }),
    );
  });

  it.each([
    true,
    undefined,
  ])("puts date filters before folder and read filters for historical inbox queries (unread: %s)", async (isUnread) => {
    const client = createMockOutlookClient([]);
    const provider = new OutlookProvider(client);
    const after = new Date("2025-04-01T00:00:00.000Z");
    const before = new Date("2025-05-01T00:00:00.000Z");

    await provider.getThreadsWithQuery({
      query: { type: "inbox", after, before, isUnread },
    });

    // Graph rejects sorted message queries when non-sort fields precede the date filter.
    expect(client.getRequestLog().at(0)?.filter).toBe(
      `receivedDateTime gt ${after.toISOString()} and receivedDateTime lt ${before.toISOString()} and parentFolderId eq 'inbox-folder-id'${isUnread ? " and isRead eq false" : ""}`,
    );
  });

  it("finds starred threads by message flag across every folder", async () => {
    const client = createMockOutlookClient([]);
    const provider = new OutlookProvider(client);

    await provider.getThreadsWithQuery({ query: { type: "starred" } });

    expect(client.getRequestLog()).toContainEqual(
      expect.objectContaining({
        apiPath: "/me/messages",
        filter: "flag/flagStatus eq 'flagged'",
      }),
    );
  });

  it("includes participants from messages outside the selected folder", async () => {
    const inboxMessage = {
      ...createMessage({
        id: "inbox-message",
        conversationId: "thread-1",
        parentFolderId: "inbox-folder-id",
      }),
      from: {
        emailAddress: {
          name: "Dana Example",
          address: "dana@example.com",
        },
      },
      toRecipients: [
        {
          emailAddress: {
            name: "Owner",
            address: "owner@example.com",
          },
        },
      ],
    } satisfies Message;
    const sentReply = {
      ...createMessage({
        id: "sent-reply",
        conversationId: "thread-1",
        parentFolderId: "sent-folder-id",
      }),
      from: {
        emailAddress: {
          name: "Owner",
          address: "owner@example.com",
        },
      },
      toRecipients: [
        {
          emailAddress: {
            name: "Dana Example",
            address: "dana@example.com",
          },
        },
      ],
    } satisfies Message;
    const client = createMockOutlookClient([inboxMessage], {
      categoryMapCache: new Map(),
      batchPost: ({ requests }) => {
        const request = requests.at(0);
        if (!request) throw new Error("Expected participant batch request");

        const requestUrl = new URL(request.url, "https://graph.microsoft.com");
        expect(requestUrl.searchParams.get("$filter")).toBe(
          "conversationId eq 'thread-1' and isDraft eq false",
        );

        return {
          responses: requests.map((request) => ({
            id: request.id,
            status: 200,
            body: { value: [inboxMessage, sentReply] },
          })),
        };
      },
    });
    const provider = new OutlookProvider(client, createTestLogger());

    const result = await provider.getThreadsWithQuery({
      query: { type: "inbox" },
      messageFormat: "metadata",
    });
    const thread = result.threads[0];

    expect(thread).toBeDefined();
    expect(
      getThreadParticipantNames(
        [...(thread?.participantMessages ?? []), ...(thread?.messages ?? [])],
        "owner@example.com",
        "me",
      ),
    ).toEqual(["Dana Example", "me"]);
    expect(thread?.messages.map((message) => message.id)).toEqual([
      "inbox-message",
    ]);
  });

  it("skips participant lookups for metadata pages that do not need them", async () => {
    const batchPost = vi.fn();
    const client = createMockOutlookClient(
      [createMessage({ id: "message-1", conversationId: "thread-1" })],
      { categoryMapCache: new Map(), batchPost },
    );
    const provider = new OutlookProvider(client, createTestLogger());

    const result = await provider.getThreadsWithQuery({
      query: { type: "inbox" },
      messageFormat: "metadata",
      skipParticipantMessages: true,
    });

    expect(result.threads.map((thread) => thread.id)).toEqual(["thread-1"]);
    expect(batchPost).not.toHaveBeenCalled();
  });

  it("omits message bodies from metadata list requests", async () => {
    const client = createMockOutlookClient([
      createMessage({ id: "message-1", conversationId: "thread-1" }),
    ]);
    const provider = new OutlookProvider(client);

    await provider.getThreadsWithQuery({ messageFormat: "metadata" });

    expect(client.getSelectLog()[0]).toContain("bodyPreview");
    expect(client.getSelectLog()[0]?.split(",")).not.toContain("body");
  });

  it.each([
    "focused",
    "other",
  ] as const)("queries the Outlook inbox's %s section", async (inboxSection) => {
    const client = createMockOutlookClient([
      createMessage({ id: `${inboxSection}-message` }),
    ]);
    const provider = new OutlookProvider(client);

    await provider.getThreadsWithQuery({
      query: { type: "inbox", inboxSection },
    });

    expect(client.getRequestLog()[0]).toMatchObject({
      apiPath: "/me/mailFolders/inbox/messages",
      filter: `inferenceClassification eq '${inboxSection}'`,
    });
  });

  it("does not apply an inbox section filter to a custom folder", async () => {
    const client = createMockOutlookClient([
      createMessage({ id: "folder-message" }),
    ]);
    const provider = new OutlookProvider(client);

    await provider.getThreadsWithQuery({
      query: { folderId: "custom-folder", inboxSection: "focused" },
    });

    expect(client.getRequestLog()[0]).toMatchObject({
      apiPath: "/me/mailFolders/custom-folder/messages",
      filter: undefined,
    });
  });

  it("filters returned threads by explicit labelIds", async () => {
    getFolderIdsMock.mockResolvedValue({
      inbox: "folder-inbox",
      archive: "folder-archive",
      drafts: "folder-drafts",
      deleteditems: "folder-trash",
      junkemail: "folder-spam",
      sentitems: "folder-sent",
    });
    vi.spyOn(outlookMessageModule, "getCategoryMap").mockResolvedValue(
      new Map([
        ["To Reply", "label-to-reply"],
        ["Processed", "label-processed"],
      ]),
    );

    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "message-with-label",
          conversationId: "thread-with-label",
          categories: ["To Reply"],
          parentFolderId: "folder-inbox",
          isRead: false,
        }),
        createMessage({
          id: "message-without-label",
          conversationId: "thread-without-label",
          parentFolderId: "folder-inbox",
          isRead: false,
        }),
      ]),
    );

    const result = await provider.getThreadsWithQuery({
      query: { labelIds: ["label-to-reply"] },
    });

    expect(result.threads.map((thread) => thread.id)).toEqual([
      "thread-with-label",
    ]);
  });

  it("uses multiple label IDs in preference to the legacy single label", async () => {
    getFolderIdsMock.mockResolvedValue({
      inbox: "folder-inbox",
      archive: "folder-archive",
      drafts: "folder-drafts",
      deleteditems: "folder-trash",
      junkemail: "folder-spam",
      sentitems: "folder-sent",
    });
    vi.spyOn(outlookMessageModule, "getCategoryMap").mockResolvedValue(
      new Map([["To Reply", "label-to-reply"]]),
    );
    const client = createMockOutlookClient([
      createMessage({
        id: "inbox-message",
        conversationId: "inbox-thread",
        categories: ["To Reply"],
        parentFolderId: "folder-inbox",
      }),
      createMessage({
        id: "archived-message",
        conversationId: "archived-thread",
        categories: ["To Reply"],
        parentFolderId: "folder-archive",
      }),
    ]);
    const provider = new OutlookProvider(client);

    const result = await provider.getThreadsWithQuery({
      query: {
        labelId: "ARCHIVE",
        labelIds: ["label-to-reply", "INBOX"],
      },
    });

    expect(result.threads.map((thread) => thread.id)).toEqual(["inbox-thread"]);
    expect(client.getRequestLog()[0]?.filter).toBeUndefined();
  });

  it("keeps paging until explicit labelIds produce enough matching threads", async () => {
    getFolderIdsMock.mockResolvedValue({
      inbox: "folder-inbox",
      archive: "folder-archive",
      drafts: "folder-drafts",
      deleteditems: "folder-trash",
      junkemail: "folder-spam",
      sentitems: "folder-sent",
    });
    vi.spyOn(outlookMessageModule, "getCategoryMap").mockResolvedValue(
      new Map([["To Reply", "label-to-reply"]]),
    );

    const provider = new OutlookProvider(
      createMockOutlookClient([], {
        responsesByApiPath: {
          "/me/messages": {
            value: [
              createMessage({
                id: "message-first-page",
                conversationId: "thread-first-page",
                parentFolderId: "folder-inbox",
              }),
            ],
            "@odata.nextLink":
              "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=next",
          },
          "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=next": {
            value: [
              createMessage({
                id: "message-second-page",
                conversationId: "thread-second-page",
                categories: ["To Reply"],
                parentFolderId: "folder-inbox",
              }),
            ],
          },
        },
      }),
    );

    const result = await provider.getThreadsWithQuery({
      query: { labelIds: ["label-to-reply"] },
      maxResults: 1,
    });

    expect(result.threads.map((thread) => thread.id)).toEqual([
      "thread-second-page",
    ]);
  });

  it.each([
    false,
    true,
  ])("drains a buffered Graph page without replaying threads (temporarily missing first thread: %s)", async (temporarilyMissing) => {
    getFolderIdsMock.mockResolvedValue({
      inbox: "folder-inbox",
      archive: "folder-archive",
      drafts: "folder-drafts",
      deleteditems: "folder-trash",
      junkemail: "folder-spam",
      sentitems: "folder-sent",
    });
    vi.spyOn(outlookMessageModule, "getCategoryMap").mockResolvedValue(
      new Map([["To Reply", "label-to-reply"]]),
    );

    let visibleThreads = ["a", "b", "c"];
    const client = createMockOutlookClient([], {
      responsesByApiPath: {
        "/me/messages": {
          value: [
            createMessage({
              id: "message-first-page",
              conversationId: "thread-first-page",
              parentFolderId: "folder-inbox",
            }),
          ],
          "@odata.nextLink":
            "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=page-2",
        },
        "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=page-2":
          () => ({
            value: visibleThreads.map((id) =>
              createMessage({
                id: `message-second-page-${id}`,
                conversationId: `thread-second-page-${id}`,
                categories: ["To Reply"],
                parentFolderId: "folder-inbox",
              }),
            ),
            "@odata.nextLink":
              "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=page-3",
          }),
        "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=page-3": {
          value: [],
        },
      },
    });
    const provider = new OutlookProvider(client);

    const firstPage = await provider.getThreadsWithQuery({
      query: { labelIds: ["label-to-reply"] },
      maxResults: 1,
    });

    expect(firstPage.threads.map((thread) => thread.id)).toEqual([
      "thread-second-page-a",
    ]);
    expect(firstPage.nextPageToken).toContain("outlook-threads:");

    if (temporarilyMissing) visibleThreads = ["b", "c"];
    const secondPage = await provider.getThreadsWithQuery({
      query: { labelIds: ["label-to-reply"] },
      maxResults: 1,
      pageToken: firstPage.nextPageToken,
    });

    expect(secondPage.threads.map((thread) => thread.id)).toEqual([
      "thread-second-page-b",
    ]);
    expect(secondPage.nextPageToken).toContain("outlook-threads:");
    visibleThreads = ["a", "b", "c"];
    const thirdPage = await provider.getThreadsWithQuery({
      query: { labelIds: ["label-to-reply"] },
      maxResults: 1,
      pageToken: secondPage.nextPageToken,
    });
    expect(thirdPage.threads.map((thread) => thread.id)).toEqual([
      "thread-second-page-c",
    ]);
    expect(thirdPage.nextPageToken).toBe(
      "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=page-3",
    );
  });

  it("excludes threads with matching label names", async () => {
    getFolderIdsMock.mockResolvedValue({
      inbox: "folder-inbox",
      archive: "folder-archive",
      drafts: "folder-drafts",
      deleteditems: "folder-trash",
      junkemail: "folder-spam",
      sentitems: "folder-sent",
    });
    vi.spyOn(outlookMessageModule, "getCategoryMap").mockResolvedValue(
      new Map([
        ["To Reply", "label-to-reply"],
        ["Processed", "label-processed"],
      ]),
    );

    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "processed-message",
          conversationId: "thread-processed",
          categories: ["Processed"],
          parentFolderId: "folder-inbox",
        }),
        createMessage({
          id: "clean-message",
          conversationId: "thread-clean",
          parentFolderId: "folder-inbox",
        }),
      ]),
    );

    const result = await provider.getThreadsWithQuery({
      query: { excludeLabelNames: ["Processed"] },
    });

    expect(result.threads.map((thread) => thread.id)).toEqual(["thread-clean"]);
  });

  it("reuses the shared Outlook message conversion path", async () => {
    const provider = new OutlookProvider(
      createMockOutlookClient(
        [
          createMessage({
            id: "message-1",
            receivedDateTime: "2026-01-01T00:00:00.000Z",
            isDraft: false,
            bodyContentType: "html",
            bodyContent: "<p>Hello</p>",
            categories: ["Priority"],
            parentFolderId: "inbox-folder-id",
          }),
        ],
        {
          categoryMapCache: new Map([["Priority", "category-1"]]),
        },
      ),
    );

    const result = await provider.getThreadsWithQuery({ query: {} });
    const message = result.threads[0]?.messages[0];

    expect(message).toMatchObject({
      id: "message-1",
      threadId: "thread-1",
      bodyContentType: "html",
      labelIds: ["INBOX", "category-1"],
      headers: {
        from: "Sender <sender@example.com>",
        to: "Recipient <recipient@example.com>",
        subject: "Subject",
        date: "2026-01-01T00:00:00.000Z",
        "message-id": "<message-1@example.com>",
      },
      rawRecipients: {
        from: {
          emailAddress: {
            name: "Sender",
            address: "sender@example.com",
          },
        },
        toRecipients: [
          {
            emailAddress: {
              name: "Recipient",
              address: "recipient@example.com",
            },
          },
        ],
        ccRecipients: [],
      },
    });
  });

  it("preserves folder labels on paginated pages", async () => {
    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "message-2",
          receivedDateTime: "2026-01-02T00:00:00.000Z",
          isDraft: false,
          parentFolderId: "inbox-folder-id",
        }),
      ]),
    );

    const result = await provider.getThreadsWithQuery({
      query: {},
      pageToken: "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=abc",
    });

    expect(result.threads[0]?.messages[0]?.labelIds).toContain("INBOX");
  });

  it("preserves sent labels for sent queries", async () => {
    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "message-3",
          receivedDateTime: "2026-01-03T00:00:00.000Z",
          isDraft: false,
          parentFolderId: "sent-folder-id",
        }),
      ]),
    );

    const result = await provider.getThreadsWithQuery({
      query: { type: "sent" },
    });

    expect(result.threads[0]?.messages[0]?.labelIds).toContain("SENT");
  });

  it("does not emit a folder filter when category lookup for labelId fails", async () => {
    getFolderIdsMock.mockResolvedValue({
      inbox: "folder-inbox",
      archive: "folder-archive",
      drafts: "folder-drafts",
      deleteditems: "folder-trash",
      junkemail: "folder-spam",
      sentitems: "folder-sent",
    });
    vi.spyOn(outlookMessageModule, "getCategoryMap").mockResolvedValue(
      new Map([["To Reply", "label-to-reply"]]),
    );
    vi.spyOn(outlookLabelModule, "getLabelById").mockRejectedValue(
      new Error("lookup failed"),
    );

    const client = createMockOutlookClient([
      createMessage({
        id: "message-with-category",
        conversationId: "thread-with-category",
        categories: ["To Reply"],
        parentFolderId: "folder-inbox",
      }),
    ]);
    const provider = new OutlookProvider(client);

    const result = await provider.getThreadsWithQuery({
      query: { labelId: "label-to-reply" },
    });

    expect(result.threads.map((thread) => thread.id)).toEqual([
      "thread-with-category",
    ]);
    expect(client.getRequestLog()[0]?.filter).toBeUndefined();
  });

  it("matches explicit category labelIds even when the category map is unavailable", async () => {
    getFolderIdsMock.mockResolvedValue({
      inbox: "folder-inbox",
      archive: "folder-archive",
      drafts: "folder-drafts",
      deleteditems: "folder-trash",
      junkemail: "folder-spam",
      sentitems: "folder-sent",
    });
    vi.spyOn(outlookMessageModule, "getCategoryMap").mockResolvedValue(
      new Map(),
    );
    vi.spyOn(outlookLabelModule, "getLabelById").mockResolvedValue({
      id: "label-to-reply",
      displayName: "To Reply",
    } as Awaited<ReturnType<typeof outlookLabelModule.getLabelById>>);

    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "message-with-category",
          conversationId: "thread-with-category",
          categories: ["To Reply"],
          parentFolderId: "folder-inbox",
        }),
      ]),
    );

    const result = await provider.getThreadsWithQuery({
      query: { labelIds: ["label-to-reply"] },
    });

    expect(result.threads.map((thread) => thread.id)).toEqual([
      "thread-with-category",
    ]);
  });

  it("ignores unresolved required category labelIds when only some IDs can be resolved", async () => {
    getFolderIdsMock.mockResolvedValue({
      inbox: "folder-inbox",
      archive: "folder-archive",
      drafts: "folder-drafts",
      deleteditems: "folder-trash",
      junkemail: "folder-spam",
      sentitems: "folder-sent",
    });
    vi.spyOn(outlookMessageModule, "getCategoryMap").mockResolvedValue(
      new Map(),
    );
    vi.spyOn(outlookLabelModule, "getLabelById").mockImplementation(
      async ({ id }) => {
        if (id === "label-to-reply") {
          return {
            id,
            displayName: "To Reply",
          } as Awaited<ReturnType<typeof outlookLabelModule.getLabelById>>;
        }

        return {
          id,
          displayName: undefined,
        } as Awaited<ReturnType<typeof outlookLabelModule.getLabelById>>;
      },
    );

    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "message-with-category",
          conversationId: "thread-with-category",
          categories: ["To Reply"],
          parentFolderId: "folder-inbox",
        }),
      ]),
    );

    const result = await provider.getThreadsWithQuery({
      query: { labelIds: ["label-to-reply", "label-without-name"] },
    });

    expect(result.threads.map((thread) => thread.id)).toEqual([
      "thread-with-category",
    ]);
  });

  it("excludes folder-backed labels when excludeLabelNames targets them", async () => {
    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "sent-message",
          conversationId: "thread-sent",
          parentFolderId: "sent-folder-id",
        }),
      ]),
    );

    const result = await provider.getThreadsWithQuery({
      query: { type: "sent", excludeLabelNames: ["SENT"] },
    });

    expect(result.threads).toEqual([]);
  });

  it("skips category lookup when the query does not need category labels", async () => {
    const getCategoryMapSpy = vi.spyOn(outlookMessageModule, "getCategoryMap");

    const provider = new OutlookProvider(
      createMockOutlookClient([
        createMessage({
          id: "sent-message",
          conversationId: "thread-sent",
          parentFolderId: "sent-folder-id",
        }),
      ]),
    );

    const result = await provider.getThreadsWithQuery({
      query: { type: "sent" },
    });

    expect(result.threads.map((thread) => thread.id)).toEqual(["thread-sent"]);
    expect(getCategoryMapSpy).not.toHaveBeenCalled();
  });
});

describe("OutlookProvider.searchThreads", () => {
  it("uses $search on the whole mailbox without $filter", async () => {
    const client = createMockOutlookClient([
      createMessage({ id: "message-1", conversationId: "thread-1" }),
    ]);
    const provider = new OutlookProvider(client);

    const result = await provider.searchThreads({ query: "quarterly invoice" });

    // The category-map lookup is also recorded, so find the search request.
    const searchRequest = client
      .getRequestLog()
      .find((request) => request.apiPath === "/me/messages");
    expect(searchRequest).toEqual({
      apiPath: "/me/messages",
      filter: undefined,
      search: '"quarterly invoice"',
    });
    expect(result.threads.map((thread) => thread.id)).toEqual(["thread-1"]);
  });

  it("keeps # and & in a typed search instead of cutting the query off", async () => {
    const client = createMockOutlookClient([]);
    const provider = new OutlookProvider(client);

    await provider.searchThreads({ query: "Ticket #4521 C&A" });

    const searchRequest = client
      .getRequestLog()
      .find((request) => request.apiPath === "/me/messages");
    expect(searchRequest?.search).toBe('"Ticket #4521 C&A"');
  });

  it("sends single advanced-search fields as quoted KQL", async () => {
    const client = createMockOutlookClient([]);
    const provider = new OutlookProvider(client);

    await provider.searchThreads({ query: "subject:test" });

    const searchRequest = client
      .getRequestLog()
      .find((request) => request.apiPath === "/me/messages");
    expect(searchRequest?.search).toBe('"subject:test"');
  });

  it("searches junk when the caller scopes the search to spam", async () => {
    const client = createMockOutlookClient([]);
    const provider = new OutlookProvider(client);

    await provider.searchThreads({ query: "invoice", folder: "spam" });

    expect(client.getRequestLog()).toContainEqual({
      apiPath: "/me/mailFolders/spam-folder-id/messages",
      filter: undefined,
      search: '"invoice"',
    });
  });

  it("searches a well-known folder instead of dropping in:inbox", async () => {
    const client = createMockOutlookClient([]);
    const provider = new OutlookProvider(client);

    await provider.searchThreads({ query: "subject:test in:inbox" });

    expect(client.getRequestLog()).toContainEqual({
      apiPath: "/me/mailFolders/inbox-folder-id/messages",
      filter: undefined,
      search: '"subject:test"',
    });
  });

  it("filters flagged mail with $filter when there is no keyword search", async () => {
    const client = createMockOutlookClient([]);
    const provider = new OutlookProvider(client);

    await provider.searchThreads({ query: "is:flagged" });

    expect(client.getRequestLog()).toContainEqual({
      apiPath: "/me/messages",
      filter: "flag/flagStatus eq 'flagged'",
      search: undefined,
    });
  });

  it("pages past unflagged $search hits until a flagged match fills the page", async () => {
    const next =
      "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=flagged-search";
    const leftover =
      "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=more";
    const unflagged = createMessage({
      id: "unflagged",
      conversationId: "thread-unflagged",
    });
    const flagged = createMessage({
      id: "flagged",
      conversationId: "thread-flagged",
    });
    flagged.flag = { flagStatus: "flagged" };

    const client = createMockOutlookClient([], {
      responsesByApiPath: {
        "/me/messages": { value: [unflagged], "@odata.nextLink": next },
        [next]: { value: [flagged], "@odata.nextLink": leftover },
      },
    });
    const provider = new OutlookProvider(client);

    const result = await provider.searchThreads({
      query: "invoice is:flagged",
      maxResults: 1,
    });

    expect(result.threads.map((thread) => thread.id)).toEqual([
      "thread-flagged",
    ]);
    expect(result.nextPageToken).toBe(leftover);
    expect(
      client
        .getRequestLog()
        .filter((request) => request.apiPath !== "/me/outlook/masterCategories")
        .map((request) => request.apiPath),
    ).toEqual(["/me/messages", next]);
    expect(
      client
        .getRequestLog()
        .find((request) => request.apiPath === "/me/messages")?.search,
    ).toBe('"invoice"');
  });

  it("does not follow $search nextLink when there is no flagged or category post-filter", async () => {
    const next =
      "https://graph.microsoft.com/v1.0/me/messages?$skiptoken=keyword";
    const client = createMockOutlookClient([], {
      responsesByApiPath: {
        "/me/messages": {
          value: [
            createMessage({ id: "message-1", conversationId: "thread-1" }),
          ],
          "@odata.nextLink": next,
        },
        [next]: {
          value: [
            createMessage({ id: "message-2", conversationId: "thread-2" }),
          ],
        },
      },
    });
    const provider = new OutlookProvider(client);

    const result = await provider.searchThreads({ query: "invoice" });

    expect(result.threads.map((thread) => thread.id)).toEqual(["thread-1"]);
    expect(result.nextPageToken).toBe(next);
    expect(
      client
        .getRequestLog()
        .filter((request) => request.apiPath !== "/me/outlook/masterCategories")
        .map((request) => request.apiPath),
    ).toEqual(["/me/messages"]);
  });
});

describe("OutlookProvider.labelMessage", () => {
  it("recreates a deleted category by name and applies it", async () => {
    vi.spyOn(outlookLabelModule, "getLabels").mockResolvedValue([]);
    vi.spyOn(outlookLabelModule, "getLabel").mockResolvedValue(null);
    const createLabelSpy = vi
      .spyOn(outlookLabelModule, "createLabel")
      .mockResolvedValue({ id: "new-category-id", displayName: "To Reply" });
    const updateCategoriesSpy = vi
      .spyOn(outlookLabelModule, "updateMessageCategories")
      .mockResolvedValue(true);

    const provider = new OutlookProvider(createMockOutlookClient([]));

    const result = await provider.labelMessage({
      messageId: "message-1",
      labelId: "deleted-category-id",
      labelName: "To Reply",
    });

    expect(createLabelSpy).toHaveBeenCalledWith(
      expect.objectContaining({ name: "To Reply" }),
    );
    expect(updateCategoriesSpy).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "message-1" }),
    );
    const { update } = updateCategoriesSpy.mock.calls[0][0];
    expect(update([])).toEqual(["To Reply"]);
    expect(result).toEqual({
      usedFallback: true,
      actualLabelId: "new-category-id",
    });
  });

  it("skips the label action when the category is gone and no name is available", async () => {
    vi.spyOn(outlookLabelModule, "getLabels").mockResolvedValue([]);
    const createLabelSpy = vi.spyOn(outlookLabelModule, "createLabel");
    const updateCategoriesSpy = vi.spyOn(
      outlookLabelModule,
      "updateMessageCategories",
    );

    const provider = new OutlookProvider(createMockOutlookClient([]));

    const result = await provider.labelMessage({
      messageId: "message-1",
      labelId: "deleted-category-id",
      labelName: null,
    });

    expect(createLabelSpy).not.toHaveBeenCalled();
    expect(updateCategoriesSpy).not.toHaveBeenCalled();
    expect(result).toEqual({});
  });
});

describe("OutlookProvider.getThreadsWithParticipant", () => {
  it("filters broad search results to exact participant matches", async () => {
    const participantEmail = "participant@example.com";
    const unrelatedMessage = createMessage({
      id: "unrelated-message",
      conversationId: "thread-unrelated",
    });
    const client = createMockOutlookClient([], {
      responsesByApiPath: {
        "/me/messages": ({ search }) => {
          if (search) {
            return {
              value: [unrelatedMessage],
              "@odata.nextLink": "https://graph.example.com/next-page",
            };
          }
          return { value: [] };
        },
      },
    });
    const logger = createTestLogger();
    const provider = new OutlookProvider(client, logger);

    const threads = await provider.getThreadsWithParticipant({
      participantEmail,
      maxThreads: 1,
    });

    expect(threads).toEqual([]);
  });
});

function createMockOutlookClient(
  messages: Message[],
  options?: {
    categoryMapCache?: Map<string, string> | null;
    folderIdCache?: Record<string, string> | null;
    responsesByApiPath?: Record<
      string,
      | {
          value: Message[];
          "@odata.nextLink"?: string;
          "@odata.count"?: number;
        }
      | ((request: { filter?: string; search?: string }) => {
          value: Message[];
          "@odata.nextLink"?: string;
        })
    >;
    batchPost?: (body: {
      requests: Array<{ id: string; method: string; url: string }>;
    }) => {
      responses: Array<{
        id: string;
        status: number;
        body: { value: Message[] };
      }>;
    };
  },
) {
  let categoryMapCache = options?.categoryMapCache ?? null;
  let folderIdCache = options?.folderIdCache ?? null;
  const requestLog: Array<{
    apiPath: string;
    filter?: string;
    orderby?: string;
    search?: string;
  }> = [];
  const selectLog: string[] = [];
  const countLog: boolean[] = [];

  return {
    getClient: () => ({
      api: (apiPath: string) => {
        let filterValue: string | undefined;
        let searchValue: string | undefined;
        let orderbyValue: string | undefined;
        const request = {
          filter: (value: string) => {
            // Record what Graph receives, since the SDK puts the value in the URL as-is.
            filterValue =
              new URL(
                `https://graph.microsoft.com/?$filter=${value}`,
              ).searchParams.get("$filter") ?? undefined;
            return request;
          },
          search: (value: string) => {
            // Record what Graph receives, since the SDK puts the value in the URL as-is.
            searchValue =
              new URL(
                `https://graph.microsoft.com/?$search=${value}`,
              ).searchParams.get("$search") ?? undefined;
            return request;
          },
          select: (value: string) => {
            selectLog.push(value);
            return request;
          },
          count: (value: boolean) => {
            countLog.push(value);
            return request;
          },
          expand: () => request,
          top: () => request,
          orderby: (value: string) => {
            orderbyValue = value;
            return request;
          },
          post: async (body: {
            requests: Array<{ id: string; method: string; url: string }>;
            inputIds?: string[];
          }) =>
            body.inputIds
              ? {
                  value: body.inputIds.map((id) => ({
                    sourceId: id,
                    targetId: id,
                  })),
                }
              : options?.batchPost?.(body),
          get: async () => {
            requestLog.push({
              apiPath,
              filter: filterValue,
              ...(orderbyValue ? { orderby: orderbyValue } : {}),
              search: searchValue,
            });
            const response = options?.responsesByApiPath?.[apiPath];
            if (typeof response === "function") {
              return response({ filter: filterValue, search: searchValue });
            }
            return response || { value: messages };
          },
        };

        return request;
      },
    }),
    getCategoryMapCache: () => categoryMapCache,
    setCategoryMapCache: (value: Map<string, string>) => {
      categoryMapCache = value;
    },
    getFolderIdCache: () => folderIdCache,
    setFolderIdCache: (value: Record<string, string>) => {
      folderIdCache = value;
    },
    getRequestLog: () => requestLog,
    getSelectLog: () => selectLog,
    getCountLog: () => countLog,
  } as any;
}

function createMessage(input: {
  id: string;
  conversationId?: string;
  receivedDateTime?: string | undefined;
  bodyPreview?: string;
  isDraft?: boolean;
  bodyContentType?: "text" | "html";
  bodyContent?: string;
  categories?: string[];
  parentFolderId?: string;
  isRead?: boolean;
}): Message {
  const {
    id,
    conversationId = "thread-1",
    bodyPreview = "",
    isDraft = false,
    bodyContentType = "text",
    bodyContent = "",
    categories = [],
    parentFolderId,
    isRead = true,
  } = input;
  const receivedDateTime = Object.hasOwn(input, "receivedDateTime")
    ? input.receivedDateTime
    : "2026-01-01T00:00:00.000Z";

  return {
    id,
    conversationId,
    conversationIndex: null,
    internetMessageId: `<${id}@example.com>`,
    subject: "Subject",
    bodyPreview,
    from: {
      emailAddress: {
        name: "Sender",
        address: "sender@example.com",
      },
    },
    sender: undefined,
    toRecipients: [
      {
        emailAddress: {
          name: "Recipient",
          address: "recipient@example.com",
        },
      },
    ],
    ccRecipients: [],
    receivedDateTime,
    isDraft,
    isRead,
    body: {
      contentType: bodyContentType,
      content: bodyContent,
    },
    categories,
    parentFolderId,
    hasAttachments: false,
  };
}

describe("OutlookProvider.createDraft", () => {
  it("addresses every recipient in a comma-separated list", async () => {
    const post = vi.fn().mockResolvedValue({ id: "draft-1" });
    const provider = new OutlookProvider(
      { getClient: () => ({ api: () => ({ post }) }) } as never,
      createTestLogger(),
    );

    await provider.createDraft({
      to: "Alice <alice@example.com>, bob@example.com",
      subject: "Notes from our call",
      messageHtml: "<p>Thanks all</p>",
    });

    expect(post.mock.calls[0]?.[0]?.toRecipients).toEqual([
      { emailAddress: { address: "alice@example.com" } },
      { emailAddress: { address: "bob@example.com" } },
    ]);
  });

  it("drops recipients without a parseable email address", async () => {
    const post = vi.fn().mockResolvedValue({ id: "draft-1" });
    const provider = new OutlookProvider(
      { getClient: () => ({ api: () => ({ post }) }) } as never,
      createTestLogger(),
    );

    await provider.createDraft({
      to: "Alice <alice@example.com>, not-an-email, bob@example.com",
      subject: "Notes from our call",
      messageHtml: "<p>Thanks all</p>",
    });

    expect(post.mock.calls[0]?.[0]?.toRecipients).toEqual([
      { emailAddress: { address: "alice@example.com" } },
      { emailAddress: { address: "bob@example.com" } },
    ]);
  });

  it("throws when no recipient has a parseable email address", async () => {
    const post = vi.fn().mockResolvedValue({ id: "draft-1" });
    const provider = new OutlookProvider(
      { getClient: () => ({ api: () => ({ post }) }) } as never,
      createTestLogger(),
    );

    await expect(
      provider.createDraft({
        to: "not-an-email, also invalid",
        subject: "Notes from our call",
        messageHtml: "<p>Thanks all</p>",
      }),
    ).rejects.toThrow("No valid recipient email addresses");

    expect(post).not.toHaveBeenCalled();
  });

  it("creates a new draft with its Cc and Bcc recipients", async () => {
    const post = vi.fn().mockResolvedValue({ id: "draft-1" });
    const provider = new OutlookProvider(
      { getClient: () => ({ api: () => ({ post }) }) } as never,
      createTestLogger(),
    );

    await provider.createDraft({
      to: "recipient@example.com",
      cc: "copied@example.com, other@example.com",
      bcc: "hidden@example.com",
      subject: "Example",
      messageHtml: "<p>Example</p>",
    });

    expect(post.mock.calls[0]?.[0]).toMatchObject({
      ccRecipients: [
        { emailAddress: { address: "copied@example.com" } },
        { emailAddress: { address: "other@example.com" } },
      ],
      bccRecipients: [{ emailAddress: { address: "hidden@example.com" } }],
    });
  });

  it("adds Cc and Bcc to a reply draft when filling it after createReply", async () => {
    const post = vi.fn().mockResolvedValue({ id: "reply-draft" });
    const patch = vi.fn().mockResolvedValue({});
    const provider = new OutlookProvider(
      { getClient: () => ({ api: () => ({ post, patch }) }) } as never,
      createTestLogger(),
    );

    await provider.createDraft({
      to: "recipient@example.com",
      cc: "copied@example.com",
      bcc: "hidden@example.com",
      subject: "Re: Example",
      messageHtml: "<p>Example</p>",
      replyToMessageId: "parent-1",
    });

    expect(patch.mock.calls[0]?.[0]).toMatchObject({
      ccRecipients: [{ emailAddress: { address: "copied@example.com" } }],
      bccRecipients: [{ emailAddress: { address: "hidden@example.com" } }],
    });
  });

  it("leaves the recipients createReply set when the draft has none yet", async () => {
    const post = vi.fn().mockResolvedValue({ id: "reply-draft" });
    const patch = vi.fn().mockResolvedValue({});
    const provider = new OutlookProvider(
      { getClient: () => ({ api: () => ({ post, patch }) }) } as never,
      createTestLogger(),
    );

    await provider.createDraft({
      to: "",
      cc: "",
      bcc: "",
      subject: "Re: Example",
      messageHtml: "<p>Example</p>",
      replyToMessageId: "parent-1",
    });

    const body = patch.mock.calls[0]?.[0];
    expect(body).not.toHaveProperty("toRecipients");
    expect(body).not.toHaveProperty("ccRecipients");
    expect(body).not.toHaveProperty("bccRecipients");
  });
});

describe("OutlookProvider.deleteLabel", () => {
  it("treats an already-deleted category as success", async () => {
    const deleteLabel = vi.fn().mockRejectedValue(
      Object.assign(new Error("Category not found"), {
        statusCode: 404,
      }),
    );
    const invalidateCategoryMapCache = vi.fn();
    const provider = new OutlookProvider(
      {
        getClient: () => ({ api: () => ({ delete: deleteLabel }) }),
        invalidateCategoryMapCache,
      } as never,
      createTestLogger(),
    );

    await expect(provider.deleteLabel("category-1")).resolves.toBeUndefined();
    expect(invalidateCategoryMapCache).toHaveBeenCalledTimes(1);
  });
});

describe("OutlookProvider.searchContacts", () => {
  it("skips Graph contact lookups during Microsoft emulation", async () => {
    const oauth = await import("@/utils/outlook/oauth");
    vi.mocked(oauth.isMicrosoftEmulationEnabled).mockReturnValue(true);
    const provider = new OutlookProvider({} as never, createTestLogger());

    await expect(provider.searchContacts("ada")).resolves.toEqual([]);
  });
});

describe("OutlookProvider.updateLabel", () => {
  it("maps a display color back to the Outlook category preset", async () => {
    const patch = vi.fn().mockResolvedValue({});
    const invalidateCategoryMapCache = vi.fn();
    const provider = new OutlookProvider(
      {
        getClient: () => ({ api: () => ({ patch }) }),
        invalidateCategoryMapCache,
      } as never,
      createTestLogger(),
    );

    await provider.updateLabel("category-1", {
      color: {
        backgroundColor: "#1ABC9C",
        textColor: "#000000",
      },
    });

    expect(patch).toHaveBeenCalledWith({ color: "preset5" });
    expect(invalidateCategoryMapCache).toHaveBeenCalledTimes(1);
  });
});

describe("OutlookProvider.getMessagesBatch", () => {
  it("skips messages Outlook no longer recognizes and returns the rest", async () => {
    const provider = new OutlookProvider(
      createMockOutlookClient([]),
      createTestLogger(),
    );
    const staleIdError = Object.assign(
      new Error(
        "Access is denied. Check credentials and try again., The store ID provided isn't an ID of an item.",
      ),
      { code: "ErrorAccessDenied", statusCode: 403 },
    );
    vi.spyOn(provider, "getMessage").mockImplementation(async (messageId) => {
      if (messageId === "stale-id") throw staleIdError;
      return { id: messageId } as Awaited<
        ReturnType<OutlookProvider["getMessage"]>
      >;
    });

    const messages = await provider.getMessagesBatch(["msg-1", "stale-id"]);

    expect(messages.map((message) => message.id)).toEqual(["msg-1"]);
  });

  it("still fails the batch on errors that are not about a missing message", async () => {
    const provider = new OutlookProvider(
      createMockOutlookClient([]),
      createTestLogger(),
    );
    const throttled = Object.assign(new Error("Too many requests"), {
      code: "TooManyRequests",
      statusCode: 429,
    });
    vi.spyOn(provider, "getMessage").mockImplementation(async (messageId) => {
      if (messageId === "msg-2") throw throttled;
      return { id: messageId } as Awaited<
        ReturnType<OutlookProvider["getMessage"]>
      >;
    });

    await expect(provider.getMessagesBatch(["msg-1", "msg-2"])).rejects.toBe(
      throttled,
    );
  });
});

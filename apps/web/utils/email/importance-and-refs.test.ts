import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { GmailLabel } from "@/utils/gmail/label";
import { GmailProvider } from "./google";
import { OutlookProvider } from "./microsoft";

// The provider methods behind Get Me To Zero, Select all and Move to
// Important / Other.

vi.mock("@/env", () => ({
  env: {
    EMAIL_ENCRYPT_SECRET: "test-encrypt-secret",
    EMAIL_ENCRYPT_SALT: "test-encrypt-salt",
  },
}));
vi.mock("@/utils/gmail/oauth", () => ({
  isGoogleOauthEmulationEnabled: vi.fn(() => false),
  getGoogleGmailApiRootUrl: vi.fn(() => "https://gmail.googleapis.com/"),
}));
vi.mock("@/utils/outlook/oauth", () => ({
  isMicrosoftEmulationEnabled: vi.fn(() => false),
}));

describe("GmailProvider bulk helpers", () => {
  it("lists inbox message ids with one search and no message reads", async () => {
    const list = vi.fn().mockResolvedValue({
      data: {
        messages: [{ id: "m1", threadId: "t1" }],
        nextPageToken: "next",
      },
    });
    const get = vi.fn();
    const provider = new GmailProvider({
      users: { messages: { list, get } },
    } as any);

    const page = await provider.listInboxMessageRefs({
      before: new Date("2026-12-01T00:00:00.000Z"),
      maxResults: 9999,
    });

    expect(page).toEqual({
      messages: [{ id: "m1", threadId: "t1" }],
      nextPageToken: "next",
    });
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        q: "in:inbox before:1796083200",
        maxResults: 500,
      }),
    );
    expect(get).not.toHaveBeenCalled();
  });

  it("marks importance in batches of 1,000", async () => {
    const batchModify = vi.fn().mockResolvedValue({});
    const provider = new GmailProvider({
      users: { messages: { batchModify } },
    } as any);
    const ids = Array.from({ length: 1001 }, (_, index) => `m${index}`);

    await provider.setMessagesImportance(ids, false);

    expect(batchModify).toHaveBeenCalledTimes(2);
    expect(batchModify.mock.calls[0][0].requestBody).toMatchObject({
      removeLabelIds: [GmailLabel.IMPORTANT],
    });
    expect(batchModify.mock.calls[0][0].requestBody.ids).toHaveLength(1000);
  });

  it("replaces an earlier importance filter for the same sender", async () => {
    const filters = {
      list: vi.fn().mockResolvedValue({
        data: {
          filter: [
            {
              id: "old-never",
              criteria: { from: "News@Vendor.example" },
              action: { removeLabelIds: [GmailLabel.IMPORTANT] },
            },
            {
              id: "unrelated",
              criteria: { from: "news@vendor.example" },
              action: { addLabelIds: ["Label_1"] },
            },
          ],
        },
      }),
      delete: vi.fn().mockResolvedValue({ status: 204 }),
      create: vi.fn().mockResolvedValue({ status: 200 }),
    };
    const provider = new GmailProvider({
      users: { settings: { filters } },
    } as any);

    await provider.setSenderImportance({
      from: "news@vendor.example",
      important: true,
    });

    expect(filters.delete).toHaveBeenCalledTimes(1);
    expect(filters.delete).toHaveBeenCalledWith(
      expect.objectContaining({ id: "old-never" }),
    );
    expect(filters.create).toHaveBeenCalledWith(
      expect.objectContaining({
        requestBody: {
          criteria: { from: "news@vendor.example" },
          action: {
            addLabelIds: [GmailLabel.IMPORTANT],
            removeLabelIds: undefined,
          },
        },
      }),
    );
  });
});

describe("GmailProvider sender importance keeps the user's other filters", () => {
  function gmailWithFilters(filter: unknown[]) {
    const filters = {
      list: vi.fn().mockResolvedValue({ data: { filter } }),
      delete: vi.fn().mockResolvedValue({ status: 204 }),
      create: vi.fn().mockResolvedValue({ status: 200 }),
    };
    const provider = new GmailProvider({
      users: { settings: { filters } },
    } as any);
    return { provider, filters };
  }

  it("keeps a sender filter's other actions and drops only its importance", async () => {
    const { provider, filters } = gmailWithFilters([
      {
        id: "invoices",
        criteria: { from: "boss@corp.example" },
        action: {
          addLabelIds: ["Label_Finance"],
          removeLabelIds: ["INBOX", GmailLabel.IMPORTANT],
          forward: "books@corp.example",
        },
      },
    ]);

    await provider.setSenderImportance({
      from: "boss@corp.example",
      important: true,
    });

    expect(filters.create.mock.calls[0][0].requestBody).toEqual({
      criteria: { from: "boss@corp.example" },
      action: {
        addLabelIds: ["Label_Finance"],
        removeLabelIds: ["INBOX"],
        forward: "books@corp.example",
      },
    });
    expect(filters.delete).toHaveBeenCalledWith(
      expect.objectContaining({ id: "invoices" }),
    );
    // Created before the old one is deleted, so a failure loses nothing.
    expect(filters.create.mock.invocationCallOrder[0]).toBeLessThan(
      filters.delete.mock.invocationCallOrder[0],
    );
    expect(filters.create.mock.calls[1][0].requestBody).toMatchObject({
      criteria: { from: "boss@corp.example" },
      action: { addLabelIds: [GmailLabel.IMPORTANT] },
    });
  });

  it("leaves a narrower filter with more conditions alone", async () => {
    const { provider, filters } = gmailWithFilters([
      {
        id: "narrow",
        criteria: { from: "boss@corp.example", subject: "invoice" },
        action: { removeLabelIds: [GmailLabel.IMPORTANT] },
      },
    ]);

    await provider.setSenderImportance({
      from: "boss@corp.example",
      important: true,
    });

    expect(filters.delete).not.toHaveBeenCalled();
    expect(filters.create).toHaveBeenCalledTimes(1);
  });
});

describe("OutlookProvider bulk helpers", () => {
  function graph(responses: Record<string, unknown>) {
    const calls: {
      path: string;
      method: string;
      body?: unknown;
      filter?: string;
      search?: string;
    }[] = [];
    const api = vi.fn((path: string) => {
      const call: (typeof calls)[number] = { path, method: "" };
      const request = {
        select: vi.fn(() => request),
        top: vi.fn(() => request),
        filter: vi.fn((value: string) => {
          call.filter = value;
          return request;
        }),
        search: vi.fn((value: string) => {
          call.search = value;
          return request;
        }),
        get: vi.fn(async () => {
          calls.push({ ...call, method: "GET" });
          return responses[path] ?? {};
        }),
        patch: vi.fn(async (body: unknown) => {
          calls.push({ ...call, method: "PATCH", body });
          return {};
        }),
        post: vi.fn(async (body: unknown) => {
          calls.push({ ...call, method: "POST", body });
          return {};
        }),
      };
      return request;
    });
    const client = {
      getClient: () => ({ api }),
    } as unknown as ConstructorParameters<typeof OutlookProvider>[0];
    return { provider: new OutlookProvider(client, createTestLogger()), calls };
  }

  it("lists inbox message ids with conversation ids", async () => {
    const { provider, calls } = graph({
      "/me/mailFolders/inbox/messages": {
        value: [{ id: "m1", conversationId: "c1" }, { id: "m2" }],
        "@odata.nextLink":
          "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skip=500",
      },
    });

    const page = await provider.listInboxMessageRefs({ starred: true });

    expect(page.messages).toEqual([{ id: "m1", threadId: "c1" }]);
    expect(page.nextPageToken).toContain("$skip=500");
    expect(decodeURIComponent(calls[0].filter ?? "")).toContain(
      "flag/flagStatus eq 'flagged'",
    );
  });

  it("moves messages between Focused and Other", async () => {
    const { provider, calls } = graph({});

    await provider.setMessagesImportance(["m1", "m2"], false);

    expect(calls).toEqual([
      expect.objectContaining({
        path: "/me/messages/m1",
        method: "PATCH",
        body: { inferenceClassification: "other" },
      }),
      expect.objectContaining({
        path: "/me/messages/m2",
        method: "PATCH",
        body: { inferenceClassification: "other" },
      }),
    ]);
  });

  it("updates an existing sender override rather than adding a second", async () => {
    const { provider, calls } = graph({
      "/me/inferenceClassification/overrides": {
        value: [
          { id: "o1", senderEmailAddress: { address: "News@Vendor.example" } },
        ],
      },
    });

    await provider.setSenderImportance({
      from: "news@vendor.example",
      important: true,
    });

    expect(calls.at(-1)).toMatchObject({
      path: "/me/inferenceClassification/overrides/o1",
      method: "PATCH",
      body: { classifyAs: "focused" },
    });
  });

  it("adds an override for a new sender", async () => {
    const { provider, calls } = graph({});

    await provider.setSenderImportance({
      from: "news@vendor.example",
      important: false,
    });

    expect(calls.at(-1)).toMatchObject({
      path: "/me/inferenceClassification/overrides",
      method: "POST",
      body: {
        classifyAs: "other",
        senderEmailAddress: { address: "news@vendor.example" },
      },
    });
  });

  it("refuses a whole domain, which Outlook can't sort", async () => {
    const { provider } = graph({});

    await expect(
      provider.setSenderImportance({
        from: "@vendor.example",
        important: true,
      }),
    ).rejects.toThrow(/domain/);
  });
});

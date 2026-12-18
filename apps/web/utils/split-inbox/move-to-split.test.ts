import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailProvider } from "@/utils/email/types";
import { setThreadSplitOverrides } from "./thread-overrides";
import {
  getConversationSender,
  MAX_EXISTING_MESSAGES,
  moveToSplit,
  resolveSenderRule,
} from "./move-to-split";

vi.mock("./thread-overrides", () => ({
  setThreadSplitOverrides: vi.fn(async () => []),
}));

const OWNER = "owner@example.com";

function provider(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    getThreadMessages: vi.fn(async () => [
      { id: "m1", headers: { from: "Alex <alex@vendor.example>" } },
      { id: "m2", headers: { from: `Me <${OWNER}>` } },
    ]),
    setMessagesImportance: vi.fn(async () => {}),
    setSenderImportance: vi.fn(async () => {}),
    listInboxMessageRefs: vi.fn(async () => ({
      messages: [
        { id: "x1", threadId: "t1" },
        { id: "x2", threadId: "t2" },
      ],
    })),
    ...overrides,
  } as unknown as EmailProvider & Record<string, ReturnType<typeof vi.fn>>;
}

describe("moveToSplit", () => {
  let emailProvider: ReturnType<typeof provider>;
  beforeEach(() => {
    emailProvider = provider();
  });

  it("moves one conversation by re-marking its messages", async () => {
    const result = await moveToSplit({
      emailAccountId: "account-1",
      emailProvider,
      ownerEmail: OWNER,
      target: "other",
      scope: "thread",
      threadId: "t1",
    });

    expect(emailProvider.setMessagesImportance).toHaveBeenCalledWith(
      ["m1", "m2"],
      false,
    );
    expect(emailProvider.setSenderImportance).not.toHaveBeenCalled();
    // Recorded, so later mail in the conversation is sorted the same way.
    expect(setThreadSplitOverrides).toHaveBeenCalledWith({
      emailAccountId: "account-1",
      overrides: [{ threadId: "t1", important: false }],
    });
    expect(result).toEqual({
      target: "other",
      scope: "thread",
      movedMessages: 2,
      more: false,
    });
  });

  it("adds a rule for the conversation's sender and re-sorts their inbox mail", async () => {
    const result = await moveToSplit({
      emailAccountId: "account-1",
      emailProvider,
      ownerEmail: OWNER,
      target: "important",
      scope: "sender",
      threadId: "t1",
    });

    expect(emailProvider.setSenderImportance).toHaveBeenCalledWith({
      from: "alex@vendor.example",
      important: true,
    });
    expect(emailProvider.listInboxMessageRefs).toHaveBeenCalledWith(
      expect.objectContaining({ from: "alex@vendor.example" }),
    );
    expect(emailProvider.setMessagesImportance).toHaveBeenCalledWith(
      ["x1", "x2"],
      true,
    );
    expect(result.from).toBe("alex@vendor.example");
  });

  it("moves a whole domain from a given address", async () => {
    await moveToSplit({
      emailAccountId: "account-1",
      emailProvider,
      ownerEmail: OWNER,
      target: "other",
      scope: "domain",
      sender: "news@Vendor.example",
    });

    expect(emailProvider.setSenderImportance).toHaveBeenCalledWith({
      from: "@vendor.example",
      important: false,
    });
  });

  it("stops re-sorting existing mail at the limit and says more remain", async () => {
    const page = Array.from({ length: 500 }, (_, index) => ({
      id: `m${index}`,
      threadId: `t${index}`,
    }));
    emailProvider = provider({
      listInboxMessageRefs: vi.fn(async () => ({
        messages: page,
        nextPageToken: "next",
      })),
    });

    const result = await moveToSplit({
      emailAccountId: "account-1",
      emailProvider,
      ownerEmail: OWNER,
      target: "other",
      scope: "sender",
      sender: "bulk@vendor.example",
    });

    expect(result.movedMessages).toBe(MAX_EXISTING_MESSAGES);
    expect(result.more).toBe(true);
  });

  it.each([
    ["friend@gmail.com", /gmail\.com is a shared mail domain/],
    ["colleague@example.com", /own domain/],
  ])("refuses to move the whole domain of %s", async (sender, message) => {
    await expect(
      moveToSplit({
        emailAccountId: "account-1",
        emailProvider,
        ownerEmail: OWNER,
        target: "other",
        scope: "domain",
        sender,
      }),
    ).rejects.toThrow(message);
    expect(emailProvider.setSenderImportance).not.toHaveBeenCalled();
    expect(emailProvider.setMessagesImportance).not.toHaveBeenCalled();
  });

  it("explains a provider that can't move a domain", async () => {
    emailProvider = provider({
      setSenderImportance: vi.fn(async () => {
        throw new Error("Outlook sorts Focused and Other by sender address");
      }),
    });

    await expect(
      moveToSplit({
        emailAccountId: "account-1",
        emailProvider,
        ownerEmail: OWNER,
        target: "other",
        scope: "domain",
        sender: "vendor.example",
      }),
    ).rejects.toThrow(/sender address/);
    expect(emailProvider.setMessagesImportance).not.toHaveBeenCalled();
  });

  it("needs a conversation for a conversation move", async () => {
    await expect(
      moveToSplit({
        emailAccountId: "account-1",
        emailProvider,
        ownerEmail: OWNER,
        target: "other",
        scope: "thread",
      }),
    ).rejects.toThrow(/conversation/);
  });
});

describe("resolveSenderRule", () => {
  it.each([
    ["Alex <alex@vendor.example>", "sender", "alex@vendor.example"],
    ["alex@vendor.example", "domain", "@vendor.example"],
    ["@vendor.example", "domain", "@vendor.example"],
    ["vendor.example", "domain", "@vendor.example"],
    ["vendor.example", "sender", null],
    ["not an address", "sender", null],
    ["localhost", "domain", null],
  ] as const)("reads %s as a %s rule: %s", (value, scope, expected) => {
    expect(resolveSenderRule(value, scope)).toBe(expected);
  });
});

describe("getConversationSender", () => {
  it("skips the mailbox owner's own replies", async () => {
    expect(await getConversationSender(provider(), "t1", OWNER)).toBe(
      "alex@vendor.example",
    );
  });
});

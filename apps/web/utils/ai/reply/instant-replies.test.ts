import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { createGenerateObject } from "@/utils/llms";
import {
  getCachedInstantReplies,
  saveInstantReplies,
} from "@/utils/redis/ai-compose";
import { getEmailAccountWithAi } from "@/utils/user/get";
import type { ParsedMessage } from "@/utils/types";
import {
  getInstantReplySkipReason,
  getReplySuggestions,
  isAutomatedMessage,
  normalizeSuggestions,
} from "./instant-replies";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/premium/limits", () => ({ assertHasAiAccess: vi.fn() }));
vi.mock("@/utils/user/get", () => ({ getEmailAccountWithAi: vi.fn() }));
vi.mock("@/utils/llms", () => ({ createGenerateObject: vi.fn() }));
vi.mock("@/utils/llms/use-cases", () => ({
  LlmUseCase: { InstantReply: "instant-reply" },
  getModelForUseCase: vi.fn(() => ({})),
}));
vi.mock("@/utils/redis/ai-compose", () => ({
  getCachedInstantReplies: vi.fn(),
  saveInstantReplies: vi.fn(async () => "OK"),
}));
vi.mock("@/utils/email/send-as", async (importActual) => {
  const actual = await importActual<typeof import("@/utils/email/send-as")>();
  return { ...actual, getSendAsEmails: vi.fn(async () => []) };
});

const logger = createTestLogger();
const owner = "owner@example.com";
const provider = {
  isSentMessage: (message: ParsedMessage) =>
    Boolean(message.labelIds?.includes("SENT")),
  getThreadMessages: vi.fn(),
};

function message(
  id: string,
  overrides: Omit<Partial<ParsedMessage>, "headers"> & {
    headers?: Partial<ParsedMessage["headers"]>;
  } = {},
): ParsedMessage {
  const { headers, ...rest } = overrides;
  return {
    id,
    threadId: "thread-1",
    snippet: "",
    historyId: "1",
    internalDate: String(Number(id.replace(/\D/g, "")) * 1000),
    labelIds: ["INBOX"],
    textPlain: "Can we meet on Thursday to go through the plan?",
    textHtml: "",
    inline: [],
    subject: "Plan",
    date: "",
    headers: {
      from: "Alex <alex@example.org>",
      to: owner,
      subject: "Plan",
      date: "Tue, 15 Dec 2026 10:00:00 +0000",
      ...headers,
    },
    ...rest,
  } as ParsedMessage;
}

describe("getInstantReplySkipReason", () => {
  const check = (messages: ParsedMessage[]) =>
    getInstantReplySkipReason({
      messages,
      userEmails: [owner],
      provider,
    });

  it("offers replies to a question addressed to the user", () => {
    expect(check([message("m1")])).toBeNull();
  });

  it("skips a conversation whose latest message the user sent", () => {
    expect(
      check([
        message("m1"),
        message("m2", { labelIds: ["SENT"], headers: { from: owner } }),
      ]),
    ).toBe("sent_by_user");
  });

  it("skips a conversation that already has a draft", () => {
    expect(check([message("m1"), message("m2", { labelIds: ["DRAFT"] })])).toBe(
      "draft_exists",
    );
  });

  it("skips mail where the user is only copied", () => {
    expect(
      check([
        message("m1", { headers: { to: "team@example.org", cc: owner } }),
      ]),
    ).toBe("user_only_cc");
  });

  it("skips automated mail", () => {
    expect(
      check([message("m1", { headers: { from: "no-reply@example.org" } })]),
    ).toBe("automated");
  });

  it("skips an empty conversation", () => {
    expect(check([])).toBe("no_messages");
  });
});

describe("isAutomatedMessage", () => {
  it.each([
    ["a newsletter", { headers: { "list-unsubscribe": "<mailto:x@y.z>" } }],
    ["a no-reply sender", { headers: { from: "Shop <noreply@shop.example>" } }],
    [
      "a calendar invitation",
      {
        attachments: [
          {
            filename: "invite.ics",
            mimeType: "text/calendar",
            size: 10,
            attachmentId: "a1",
            headers: {},
          },
        ],
      },
    ],
  ])("treats %s as automated", (_name, overrides) => {
    expect(
      isAutomatedMessage(message("m1", overrides as Partial<ParsedMessage>)),
    ).toBe(true);
  });

  it("treats a person's message as answerable", () => {
    expect(isAutomatedMessage(message("m1"))).toBe(false);
  });
});

describe("normalizeSuggestions", () => {
  it("trims, drops blanks and duplicates, and keeps three", () => {
    expect(
      normalizeSuggestions([
        "  Sounds good. ",
        "",
        "sounds good.",
        "Thursday works.",
        "Can we do Friday?",
        "One more",
      ]),
    ).toEqual(["Sounds good.", "Thursday works.", "Can we do Friday?"]);
  });
});

describe("getReplySuggestions", () => {
  const generate = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getEmailAccountWithAi).mockResolvedValue({
      id: "acc-1",
      userId: "user-1",
      email: owner,
      about: null,
      timezone: null,
      user: { aiApiKey: null, aiProvider: null, aiModel: null },
    } as never);
    vi.mocked(createGenerateObject).mockReturnValue(generate as never);
    prisma.emailAccount.findUnique.mockResolvedValue({
      writingStyle: "Short and warm.",
      learnedWritingStyle: null,
    } as never);
    provider.getThreadMessages.mockResolvedValue([message("m1")]);
    vi.mocked(getCachedInstantReplies).mockResolvedValue(null);
  });

  const run = () =>
    getReplySuggestions({
      emailAccountId: "acc-1",
      emailProvider: provider as never,
      threadId: "thread-1",
      logger,
    });

  it("generates three replies once and caches them by message", async () => {
    generate.mockResolvedValue({
      object: {
        needsReply: true,
        replies: ["Thursday works.", "I can't on Thursday.", "What time?"],
      },
    });

    const result = await run();

    expect(result).toEqual({
      threadId: "thread-1",
      messageId: "m1",
      suggestions: ["Thursday works.", "I can't on Thursday.", "What time?"],
      skipReason: null,
      cached: false,
    });
    expect(generate).toHaveBeenCalledOnce();
    expect(generate.mock.calls[0][0].prompt).toContain("Short and warm.");
    expect(saveInstantReplies).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
      messageId: "m1",
      value: {
        needsReply: true,
        suggestions: ["Thursday works.", "I can't on Thursday.", "What time?"],
      },
    });
  });

  it("serves a cached result without calling the model", async () => {
    vi.mocked(getCachedInstantReplies).mockResolvedValue({
      needsReply: true,
      suggestions: ["Yes."],
    });

    const result = await run();

    expect(result).toMatchObject({ suggestions: ["Yes."], cached: true });
    expect(generate).not.toHaveBeenCalled();
  });

  it("caches a message that needs no reply so it is never asked again", async () => {
    generate.mockResolvedValue({
      object: { needsReply: false, replies: [] },
    });

    const result = await run();

    expect(result).toMatchObject({
      suggestions: [],
      skipReason: "no_reply_needed",
    });
    expect(saveInstantReplies).toHaveBeenCalledWith(
      expect.objectContaining({
        value: { needsReply: false, suggestions: [] },
      }),
    );

    vi.mocked(getCachedInstantReplies).mockResolvedValue({
      needsReply: false,
      suggestions: [],
    });
    generate.mockClear();
    await expect(run()).resolves.toMatchObject({
      skipReason: "no_reply_needed",
      cached: true,
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it("never calls the model when the user sent the latest message", async () => {
    provider.getThreadMessages.mockResolvedValue([
      message("m1"),
      message("m2", { labelIds: ["SENT"], headers: { from: owner } }),
    ]);

    await expect(run()).resolves.toMatchObject({
      messageId: "m2",
      skipReason: "sent_by_user",
    });
    expect(getCachedInstantReplies).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });
});

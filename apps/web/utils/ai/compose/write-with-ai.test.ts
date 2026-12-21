import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/__mocks__/prisma";
import { aiExtractRelevantKnowledge } from "@/utils/ai/knowledge/extract";
import { createGenerateObject } from "@/utils/llms";
import { assertHasAiAccess } from "@/utils/premium/limits";
import {
  getCachedWriteWithAi,
  saveWriteWithAi,
} from "@/utils/redis/ai-compose";
import type { ParsedMessage } from "@/utils/types";
import { getEmailAccountWithAi, getWritingStyle } from "@/utils/user/get";
import {
  buildWriteWithAiPrompt,
  writeWithAi,
  writeWithAiTextToHtml,
} from "./write-with-ai";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/premium/limits", () => ({ assertHasAiAccess: vi.fn() }));
vi.mock("@/utils/user/get", () => ({
  getEmailAccountWithAi: vi.fn(),
  getWritingStyle: vi.fn(),
}));
vi.mock("@/utils/llms", () => ({ createGenerateObject: vi.fn() }));
vi.mock("@/utils/llms/use-cases", () => ({
  LlmUseCase: { WriteWithAi: "write-with-ai" },
  getModelForUseCase: vi.fn(() => ({})),
}));
vi.mock("@/utils/ai/knowledge/extract", () => ({
  aiExtractRelevantKnowledge: vi.fn(),
}));
vi.mock("@/utils/redis/ai-compose", () => ({
  getCachedWriteWithAi: vi.fn(),
  saveWriteWithAi: vi.fn(async () => "OK"),
}));

const logger = createTestLogger();
const generate = vi.fn();
const provider = { getThreadMessages: vi.fn() };

function message(id: string, labelIds = ["INBOX"]): ParsedMessage {
  return {
    id,
    threadId: "thread-1",
    snippet: "",
    historyId: "1",
    internalDate: String(Number(id.replace(/\D/g, "")) * 1000),
    labelIds,
    textPlain: `Body of ${id}: are you free on Thursday?`,
    textHtml: "",
    inline: [],
    subject: "Plan",
    date: "",
    headers: {
      from: "alex@example.org",
      to: "owner@example.com",
      subject: "Plan",
      date: "Tue, 15 Dec 2026 10:00:00 +0000",
    },
  } as ParsedMessage;
}

describe("writeWithAiTextToHtml", () => {
  it("turns paragraphs into editor blocks and escapes text", () => {
    expect(
      writeWithAiTextToHtml("Hi <b>there</b>\nline two\n\nSecond", {
        target: "body",
        allowHiddenLinks: true,
      }),
    ).toBe(
      "<div>Hi &lt;b&gt;there&lt;/b&gt;<br>line two</div><div><br></div><div>Second</div>",
    );
  });

  it("keeps a one-paragraph selection replacement inline", () => {
    expect(
      writeWithAiTextToHtml("Thanks a lot", {
        target: "selection",
        allowHiddenLinks: true,
      }),
    ).toBe("Thanks a lot");
  });

  it("drops unsafe links and keeps safe ones", () => {
    const html = writeWithAiTextToHtml(
      "[Docs](https://example.com/docs) and [bad](javascript:alert(1))",
      { target: "body", allowHiddenLinks: true },
    );
    expect(html).toContain('<a href="https://example.com/docs">Docs</a>');
    expect(html).not.toContain(`href="javascript`);
  });
});

describe("buildWriteWithAiPrompt", () => {
  it("includes the draft, selection, instruction and thread", () => {
    const prompt = buildWriteWithAiPrompt({
      emailAccountEmail: "owner@example.com",
      instruction: "Make it shorter",
      draftText: "A long draft",
      selectedText: "long",
      threadMessages: [
        {
          id: "m1",
          from: "alex@example.org",
          to: "owner@example.com",
          subject: "Plan",
          content: "Are you free?",
        },
      ],
      context: "Writing style: brief",
      currentDate: new Date("2026-12-17T10:00:00Z"),
    });
    expect(prompt).toContain("<current_draft>\nA long draft\n</current_draft>");
    expect(prompt).toContain("<selected_text>\nlong\n</selected_text>");
    expect(prompt).toContain("<instruction>\nMake it shorter\n</instruction>");
    expect(prompt).toContain("Are you free?");
    expect(prompt).toContain("Writing style: brief");
  });

  it("marks a new message and an empty draft", () => {
    const prompt = buildWriteWithAiPrompt({
      emailAccountEmail: "owner@example.com",
      instruction: "Invite the team to lunch",
      draftText: "",
      selectedText: "",
      threadMessages: [],
      context: "",
      currentDate: new Date(),
    });
    expect(prompt).toContain("This is a new message, not a reply.");
    expect(prompt).toContain("(empty)");
    expect(prompt).not.toContain("<selected_text>");
  });
});

describe("writeWithAi", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getEmailAccountWithAi).mockResolvedValue({
      id: "acc-1",
      userId: "user-1",
      email: "owner@example.com",
      about: null,
      timezone: null,
      calendarBookingLink: null,
      user: { aiApiKey: null, aiProvider: null, aiModel: null },
    } as never);
    vi.mocked(getWritingStyle).mockResolvedValue("Friendly, brief.");
    vi.mocked(createGenerateObject).mockReturnValue(generate as never);
    vi.mocked(getCachedWriteWithAi).mockResolvedValue(null);
    vi.mocked(aiExtractRelevantKnowledge).mockResolvedValue(null);
    prisma.emailAccount.findUnique.mockResolvedValue({
      learnedWritingStyle: null,
      signature: "<b>Owner</b>",
      allowHiddenAiDraftLinks: false,
    } as never);
    prisma.knowledge.findMany.mockResolvedValue([]);
    provider.getThreadMessages.mockResolvedValue([
      message("m2"),
      message("m1"),
      message("m3", ["DRAFT"]),
    ]);
    generate.mockResolvedValue({ object: { text: "Yes, Thursday works." } });
  });

  it("writes a reply with the thread, style and signature rule", async () => {
    const result = await writeWithAi({
      emailAccountId: "acc-1",
      emailProvider: provider as never,
      instruction: "Write a reply that says yes",
      threadId: "thread-1",
      logger,
    });

    expect(assertHasAiAccess).toHaveBeenCalled();
    expect(result).toEqual({
      text: "Yes, Thursday works.",
      html: "<div>Yes, Thursday works.</div>",
      target: "body",
      cached: false,
    });
    const { prompt } = generate.mock.calls[0][0];
    expect(prompt).toContain("Friendly, brief.");
    expect(prompt).toContain("configured signature");
    expect(prompt.indexOf("Body of m1")).toBeLessThan(
      prompt.indexOf("Body of m2"),
    );
    expect(prompt).not.toContain("Body of m3");
    expect(saveWriteWithAi).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "acc-1",
        text: "Yes, Thursday works.",
        request: expect.objectContaining({ latestMessageId: "m2" }),
      }),
    );
  });

  it("replaces only the selection when text is selected", async () => {
    generate.mockResolvedValue({ object: { text: "quickly" } });
    const result = await writeWithAi({
      emailAccountId: "acc-1",
      emailProvider: null,
      instruction: "Simpler word",
      draftText: "I will reply expeditiously.",
      selectedText: "expeditiously",
      logger,
    });
    expect(result).toMatchObject({ target: "selection", html: "quickly" });
    expect(provider.getThreadMessages).not.toHaveBeenCalled();
  });

  it("returns a cached result without calling the model", async () => {
    vi.mocked(getCachedWriteWithAi).mockResolvedValue("Cached text");
    const result = await writeWithAi({
      emailAccountId: "acc-1",
      emailProvider: provider as never,
      instruction: "Write a reply that says yes",
      threadId: "thread-1",
      logger,
    });
    expect(result).toMatchObject({ text: "Cached text", cached: true });
    expect(generate).not.toHaveBeenCalled();
  });

  it("refuses an empty instruction", async () => {
    await expect(
      writeWithAi({
        emailAccountId: "acc-1",
        emailProvider: null,
        instruction: "   ",
        logger,
      }),
    ).rejects.toThrow("Say what to write");
  });
});

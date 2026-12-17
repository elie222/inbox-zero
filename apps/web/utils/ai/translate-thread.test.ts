import { beforeEach, describe, expect, it, vi } from "vitest";
import { getEmailAccount, getMockMessage } from "@/__tests__/helpers";
import { aiTranslateEmails } from "@/utils/ai/translate-email";
import { assertHasAiAccess } from "@/utils/premium/limits";
import { getEmailAccountWithAi } from "@/utils/user/get";
import { translateThreadMessages } from "./translate-thread";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/premium/limits", () => ({ assertHasAiAccess: vi.fn() }));
vi.mock("@/utils/user/get", () => ({ getEmailAccountWithAi: vi.fn() }));
vi.mock("@/utils/ai/translate-email", () => ({ aiTranslateEmails: vi.fn() }));

const getMessagesBatch = vi.fn();
const getEmailProvider = vi.fn(async () => ({ getMessagesBatch }) as never);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getEmailAccountWithAi).mockResolvedValue(
    getEmailAccount() as never,
  );
  vi.mocked(aiTranslateEmails).mockImplementation(async ({ texts }) =>
    texts.map((text) => ({ text: `de:${text}`, sourceLanguage: "en" })),
  );
});

describe("translateThreadMessages", () => {
  it("refuses a user without AI access before connecting to the mailbox", async () => {
    vi.mocked(assertHasAiAccess).mockRejectedValueOnce(
      new Error("Upgrade to use AI"),
    );

    await expect(
      translateThreadMessages({
        emailAccountId: "acc-1",
        getEmailProvider,
        messageIds: ["m1"],
        targetLanguage: "de",
      }),
    ).rejects.toThrow("Upgrade to use AI");
    expect(getEmailProvider).not.toHaveBeenCalled();
  });

  it("uses the subject the caller gives and names messages the mailbox did not return", async () => {
    getMessagesBatch.mockResolvedValue([
      getMockMessage({
        id: "m2",
        subject: "Re: Revised",
        textPlain: "Hi",
        textHtml: "<p>Hi</p>",
      }),
    ]);

    const result = await translateThreadMessages({
      emailAccountId: "acc-1",
      getEmailProvider,
      messageIds: ["m1", "m2"],
      targetLanguage: "de",
      subject: "Original",
    });

    expect(vi.mocked(aiTranslateEmails).mock.calls[0][0].texts[0]).toBe(
      "Original",
    );
    expect(result.subject).toBe("de:Original");
    expect(result.missingIds).toEqual(["m1"]);
    expect(result.messages).toEqual([
      { id: "m1", text: "", sourceLanguage: null },
      { id: "m2", text: "de:Hi", sourceLanguage: "en" },
    ]);
  });

  it("refuses when the mailbox returned none of the messages", async () => {
    getMessagesBatch.mockResolvedValue([]);

    await expect(
      translateThreadMessages({
        emailAccountId: "acc-1",
        getEmailProvider,
        messageIds: ["m1"],
        targetLanguage: "de",
      }),
    ).rejects.toThrow("Email not found");
  });

  it("returns every message as missing when allowed to find none", async () => {
    getMessagesBatch.mockResolvedValue([]);

    const result = await translateThreadMessages({
      emailAccountId: "acc-1",
      getEmailProvider,
      messageIds: ["m20"],
      targetLanguage: "de",
      subject: "Original",
      allowNoneFound: true,
    });

    expect(result).toEqual({
      subject: "de:Original",
      messages: [{ id: "m20", text: "", sourceLanguage: null }],
      missingIds: ["m20"],
    });
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordAdditionalWrite } from "@/utils/audit/prisma-extension";
import prisma from "@/utils/__mocks__/prisma";
import { REDACTED_TEXT, softDeleteChat } from "./soft-delete";

vi.mock("@/utils/prisma");
vi.mock("@/utils/audit/prisma-extension", () => ({
  recordAdditionalWrite: vi.fn(),
}));

describe("softDeleteChat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns false when no chat is owned by the email account", async () => {
    prisma.chat.findFirst.mockResolvedValue(null);

    const result = await softDeleteChat({
      chatId: "chat-1",
      emailAccountId: "ea_1",
    });

    expect(result).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("is idempotent for an already soft-deleted chat", async () => {
    prisma.chat.findFirst.mockResolvedValue({
      id: "chat-1",
      deletedAt: new Date("2026-01-01"),
    } as never);

    const result = await softDeleteChat({
      chatId: "chat-1",
      emailAccountId: "ea_1",
    });

    expect(result).toBe(true);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("does not report a successful memory redaction if the transaction rolls back", async () => {
    prisma.chat.findFirst.mockResolvedValue({
      id: "chat-1",
      deletedAt: null,
    } as never);
    prisma.$transaction.mockRejectedValueOnce(new Error("rolled back"));
    await expect(
      softDeleteChat({ chatId: "chat-1", emailAccountId: "ea_1" }),
    ).rejects.toThrow("rolled back");
    expect(recordAdditionalWrite).not.toHaveBeenCalled();
  });

  it("redacts messages, compactions, memories, and clears the name in one transaction", async () => {
    prisma.chat.findFirst.mockResolvedValue({
      id: "chat-1",
      deletedAt: null,
    } as never);
    prisma.$transaction.mockResolvedValue([{}, {}, {}, 2] as never);

    const result = await softDeleteChat({
      chatId: "chat-1",
      emailAccountId: "ea_1",
    });

    expect(result).toBe(true);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);

    expect(prisma.chat.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "chat-1" },
        data: expect.objectContaining({
          name: null,
          deletedAt: expect.any(Date),
          teamsThreadId: null,
        }),
      }),
    );

    expect(prisma.chatMessage.updateMany).toHaveBeenCalledWith({
      where: { chatId: "chat-1" },
      data: { parts: [{ type: "text", text: REDACTED_TEXT }] },
    });
    expect(prisma.chatCompaction.updateMany).toHaveBeenCalledWith({
      where: { chatId: "chat-1" },
      data: { summary: REDACTED_TEXT },
    });
    expect(recordAdditionalWrite).toHaveBeenCalledWith(
      "ChatMemory",
      "updateMany",
      expect.any(Number),
      2,
    );
    const [sql, redacted, chatId] = prisma.$executeRaw.mock.calls[0];
    expect(String(sql)).toContain('"id" = gen_random_uuid()');
    expect(redacted).toBe(REDACTED_TEXT);
    expect(chatId).toBe("chat-1");
  });
});

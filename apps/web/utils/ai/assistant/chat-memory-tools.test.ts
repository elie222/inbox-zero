import { beforeEach, describe, expect, it, vi } from "vitest";
import { createScopedLogger } from "@/utils/logger";
import { deleteMemoryTool, searchMemoriesTool } from "./chat-memory-tools";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    chatMemory: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma", () => ({ default: mockPrisma }));

const logger = createScopedLogger("chat-memory-tools.test");

describe("chat-memory-tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("searchMemoriesTool returns memory ids alongside content and date", async () => {
    mockPrisma.chatMemory.findMany.mockResolvedValueOnce([
      {
        id: "mem-1",
        content: "I prefer 30-minute meetings",
        createdAt: new Date("2026-12-24T00:00:00.000Z"),
      },
    ]);

    const tool = searchMemoriesTool({
      email: "user@example.com",
      emailAccountId: "acct-1",
      logger,
    });

    const result = await tool.execute({ query: "meetings" }, {} as never);

    expect(result).toEqual({
      memories: [
        {
          id: "mem-1",
          content: "I prefer 30-minute meetings",
          date: "2026-12-24",
        },
      ],
    });
  });

  it("deleteMemoryTool prepares a pending confirmation instead of deleting immediately", async () => {
    mockPrisma.chatMemory.findFirst.mockResolvedValueOnce({
      id: "mem-1",
      content: "I prefer 30-minute meetings",
    });

    const tool = deleteMemoryTool({
      email: "user@example.com",
      emailAccountId: "acct-1",
      logger,
    });

    const result = await tool.execute({ memoryId: "mem-1" }, {} as never);

    expect(mockPrisma.chatMemory.findFirst).toHaveBeenCalledWith({
      where: { id: "mem-1", emailAccountId: "acct-1" },
      select: { id: true, content: true },
    });
    expect(mockPrisma.chatMemory.deleteMany).not.toHaveBeenCalled();
    expect(result).toEqual({
      success: true,
      deleted: false,
      actionType: "delete_memory",
      requiresConfirmation: true,
      confirmationState: "pending",
      memoryId: "mem-1",
      content: "I prefer 30-minute meetings",
    });
  });

  it("deleteMemoryTool returns an error when no matching memory exists", async () => {
    mockPrisma.chatMemory.findFirst.mockResolvedValueOnce(null);

    const tool = deleteMemoryTool({
      email: "user@example.com",
      emailAccountId: "acct-1",
      logger,
    });

    const result = await tool.execute({ memoryId: "missing-id" }, {} as never);

    expect(result).toEqual({
      success: false,
      error:
        "Memory not found. Call searchMemories first to get a valid memoryId.",
    });
  });
});

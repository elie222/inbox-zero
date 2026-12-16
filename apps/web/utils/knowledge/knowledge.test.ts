import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import prisma from "@/utils/__mocks__/prisma";
import { createKnowledge, updateKnowledge } from "./knowledge";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/premium/server", () => ({
  checkHasAccess: vi.fn().mockResolvedValue(true),
}));

const duplicateTitle = new Prisma.PrismaClientKnownRequestError(
  "Unique constraint failed",
  {
    code: "P2002",
    clientVersion: "test",
    meta: { target: ["emailAccountId", "title"] },
  },
);

describe("knowledge store", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.knowledge.count.mockResolvedValue(0);
  });

  it("reports a duplicate title in words when creating", async () => {
    prisma.knowledge.create.mockRejectedValue(duplicateTitle);
    await expect(
      createKnowledge({
        emailAccountId: "acc-1",
        userId: "user-1",
        title: "Pricing",
        content: "Rates",
      }),
    ).rejects.toThrow('You already have a knowledge entry called "Pricing".');
  });

  it("reports a duplicate title in words when renaming", async () => {
    prisma.knowledge.update.mockRejectedValue(duplicateTitle);
    await expect(
      updateKnowledge({
        emailAccountId: "acc-1",
        userId: "user-1",
        id: "k-1",
        title: "Pricing",
        content: "Rates",
      }),
    ).rejects.toThrow('You already have a knowledge entry called "Pricing".');
  });
});

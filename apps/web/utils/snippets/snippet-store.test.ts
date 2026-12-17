import { describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  createSnippet,
  snippetDefaultsData,
  updateSnippet,
} from "./snippet-store";

vi.mock("@/utils/prisma");

describe("snippetDefaultsData", () => {
  it("keeps fields left out, clears empty ones and trims the rest", () => {
    expect(
      snippetDefaultsData({
        subject: "  Pricing  ",
        to: "",
        cc: null,
      }),
    ).toEqual({ subject: "Pricing", to: null, cc: null });
    expect(snippetDefaultsData({})).toEqual({});
  });
});

describe("createSnippet and updateSnippet", () => {
  it("store the subject and recipient defaults", async () => {
    prisma.snippet.create.mockResolvedValue({ id: "s1" } as never);
    await createSnippet({
      emailAccountId: "acc-1",
      shortcut: "pricing",
      content: "Our prices",
      subject: "Pricing",
      to: "sales@example.com",
    });
    expect(prisma.snippet.create).toHaveBeenCalledWith({
      data: {
        content: "Our prices",
        emailAccountId: "acc-1",
        shortcut: "pricing",
        subject: "Pricing",
        to: "sales@example.com",
      },
    });

    prisma.snippet.updateMany.mockResolvedValue({ count: 1 });
    await updateSnippet({
      emailAccountId: "acc-1",
      id: "s1",
      shortcut: "pricing",
      content: "New prices",
      bcc: "",
    });
    expect(prisma.snippet.updateMany).toHaveBeenCalledWith({
      where: { emailAccountId: "acc-1", id: "s1" },
      data: { content: "New prices", shortcut: "pricing", bcc: null },
    });
  });
});

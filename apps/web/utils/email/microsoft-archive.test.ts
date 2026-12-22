import { beforeEach, describe, expect, it, vi } from "vitest";
import { OutlookProvider } from "./microsoft";
import type { EmailProvider } from "@/utils/email/types";
import type { OutlookClient } from "@/utils/outlook/client";
import { archiveThread, updateMessageCategories } from "@/utils/outlook/label";
import { listThreadMessages } from "@/utils/outlook/thread-helpers";

vi.mock("@/utils/outlook/label", () => ({
  archiveThread: vi.fn(),
  updateMessageCategories: vi.fn(),
}));
vi.mock("@/utils/outlook/thread-helpers", () => ({
  listThreadMessages: vi.fn(),
}));

describe("Outlook archive with a category", () => {
  const owner = "owner@example.com";
  const provider = new OutlookProvider({} as OutlookClient);
  const mailbox: Pick<EmailProvider, "archiveThreadWithLabel"> = provider;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(provider, "getLabels").mockResolvedValue([
      { id: "cat-1", name: "Finance", type: "user" },
    ]);
    vi.mocked(listThreadMessages).mockResolvedValue([{ id: "a" }, { id: "b" }]);
  });

  it("adds the category by name before moving and keeps existing categories", async () => {
    const categories: Record<string, string[]> = {
      a: ["Existing"],
      b: ["Finance"],
    };
    vi.mocked(updateMessageCategories).mockImplementation(
      async ({ messageId, update }) => {
        categories[messageId] = update(categories[messageId]);
        return true;
      },
    );
    await mailbox.archiveThreadWithLabel("t", owner, "cat-1");
    expect(archiveThread).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ threadId: "t", folderId: "archive" }),
    );
    expect(categories).toEqual({ a: ["Existing", "Finance"], b: ["Finance"] });
    expect(updateMessageCategories).toHaveBeenCalledBefore(
      vi.mocked(archiveThread),
    );
  });

  it("leaves the plain archive path alone", async () => {
    await mailbox.archiveThreadWithLabel("t", owner);
    expect(archiveThread).toHaveBeenCalledOnce();
    expect(provider.getLabels).not.toHaveBeenCalled();
    expect(listThreadMessages).not.toHaveBeenCalled();
  });

  it("does not silently archive when a category is missing", async () => {
    await expect(
      mailbox.archiveThreadWithLabel("t", owner, "gone"),
    ).rejects.toThrow();
    expect(archiveThread).not.toHaveBeenCalled();
  });

  it("propagates a failed category write before moving", async () => {
    vi.mocked(updateMessageCategories).mockRejectedValue(new Error("write"));
    await expect(
      mailbox.archiveThreadWithLabel("t", owner, "cat-1"),
    ).rejects.toThrow("write");
    expect(archiveThread).not.toHaveBeenCalled();
  });
});

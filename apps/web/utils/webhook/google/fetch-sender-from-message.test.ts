import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import type { EmailProvider } from "@/utils/email/types";
import { fetchSenderFromMessage } from "./fetch-sender-from-message";

function createProvider(getMessage: EmailProvider["getMessage"]) {
  return { getMessage } as unknown as EmailProvider;
}

describe("fetchSenderFromMessage", () => {
  it("returns the extracted sender address on success", async () => {
    const provider = createProvider(
      vi.fn().mockResolvedValue({
        headers: { from: "Sender Name <sender@example.com>" },
      }),
    );

    const sender = await fetchSenderFromMessage(
      "msg-1",
      provider,
      createTestLogger(),
    );

    expect(sender).toBe("sender@example.com");
  });

  it("rethrows invalid_grant errors so webhook history processing aborts", async () => {
    const error = new Error("invalid_grant");
    const provider = createProvider(vi.fn().mockRejectedValue(error));

    await expect(
      fetchSenderFromMessage("msg-1", provider, createTestLogger()),
    ).rejects.toBe(error);
  });

  it("rethrows insufficient permissions errors so webhook history processing aborts", async () => {
    const error = Object.assign(
      new Error("Request had insufficient authentication scopes."),
      { code: 403 },
    );
    const provider = createProvider(vi.fn().mockRejectedValue(error));

    await expect(
      fetchSenderFromMessage("msg-1", provider, createTestLogger()),
    ).rejects.toBe(error);
  });

  it("rethrows Gmail rate limit errors so webhook history processing aborts", async () => {
    const error = Object.assign(new Error("Too Many Requests"), {
      code: 429,
      status: 429,
    });
    const provider = createProvider(vi.fn().mockRejectedValue(error));

    await expect(
      fetchSenderFromMessage("msg-1", provider, createTestLogger()),
    ).rejects.toBe(error);
  });

  it("returns null when the message was deleted", async () => {
    const error = new Error("Requested entity was not found.");
    const provider = createProvider(vi.fn().mockRejectedValue(error));

    await expect(
      fetchSenderFromMessage("msg-1", provider, createTestLogger()),
    ).resolves.toBeNull();
  });

  it("returns null for non-account unknown errors", async () => {
    const error = new Error("Unexpected parse failure");
    const provider = createProvider(vi.fn().mockRejectedValue(error));

    await expect(
      fetchSenderFromMessage("msg-1", provider, createTestLogger()),
    ).resolves.toBeNull();
  });
});

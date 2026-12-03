import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendDraftForMcp } from "@/utils/mcp/send-draft";

const getDraft = vi.fn();
const executeDurableEmailSend = vi.fn();

vi.mock("@/utils/mail", () => ({ ensureEmailSendingEnabled: vi.fn() }));
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(async () => ({
    id: "acc-1",
    provider: "microsoft",
    email: "me@example.com",
  })),
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => ({ getDraft })),
}));
vi.mock("@/utils/email/durable-email-send", () => ({
  executeDurableEmailSend: (...args: unknown[]) =>
    executeDurableEmailSend(...args),
}));

const logger = { with: () => logger, info: vi.fn(), warn: vi.fn() } as never;

function draft(headers: Record<string, string>, extra = {}) {
  return {
    id: "d1",
    threadId: "t1",
    subject: "Hello",
    headers,
    textPlain: "a < b & c",
    ...extra,
  };
}

describe("sendDraftForMcp", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeDurableEmailSend.mockResolvedValue({
      status: "applied",
      result: {},
    });
  });

  const run = (confirmRecipients: string) =>
    sendDraftForMcp({
      userId: "u1",
      draftId: "d1",
      confirmRecipients,
      logger,
    });

  it("sends when every recipient is confirmed, keeping Cc and Bcc", async () => {
    getDraft.mockResolvedValue(
      draft({ to: "A <a@x.com>", cc: "c@x.com", bcc: "b@x.com" }),
    );
    const result = await run("b@x.com, a@x.com, C@x.com");
    expect(result.sent).toBe(true);
    const email = executeDurableEmailSend.mock.calls[0][0].input.email;
    expect(email.bcc).toBe("b@x.com");
    expect(email.cc).toBe("c@x.com");
    expect(email.providerDraftId).toBe("d1");
  });

  it("refuses when a Cc recipient is not confirmed", async () => {
    getDraft.mockResolvedValue(draft({ to: "a@x.com", cc: "c@x.com" }));
    await expect(run("a@x.com")).rejects.toThrow("does not match");
    expect(executeDurableEmailSend).not.toHaveBeenCalled();
  });

  it("refuses duplicates that hide a missing recipient", async () => {
    getDraft.mockResolvedValue(draft({ to: "a@x.com, b@x.com" }));
    await expect(run("a@x.com, a@x.com")).rejects.toThrow("does not match");
  });

  it("refuses a missing draft and a draft with no To", async () => {
    getDraft.mockResolvedValue(null);
    await expect(run("a@x.com")).rejects.toThrow("Draft not found");
    getDraft.mockResolvedValue(draft({ cc: "c@x.com" }));
    await expect(run("c@x.com")).rejects.toThrow("no recipient");
  });

  it("escapes plain-text bodies and keeps real HTML bodies", async () => {
    getDraft.mockResolvedValue(draft({ to: "a@x.com" }));
    await run("a@x.com");
    expect(
      executeDurableEmailSend.mock.calls[0][0].input.email.messageHtml,
    ).toContain("a &lt; b &amp; c");
    getDraft.mockResolvedValue(
      draft({ to: "a@x.com" }, { textHtml: "<p>Hi</p>" }),
    );
    await run("a@x.com");
    expect(
      executeDurableEmailSend.mock.calls[1][0].input.email.messageHtml,
    ).toBe("<p>Hi</p>");
  });

  it("does not report sent for retry, uncertain or rejected outcomes", async () => {
    getDraft.mockResolvedValue(draft({ to: "a@x.com" }));
    for (const status of ["retry", "uncertain", "rejected", "blocked_auth"]) {
      executeDurableEmailSend.mockResolvedValueOnce({ status });
      expect((await run("a@x.com")).sent).toBe(false);
    }
  });
});

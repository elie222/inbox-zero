import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createTestLogger } from "@/__tests__/helpers";
import { env } from "@/env";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import { fetchMessagesAndGenerateDraftWithConfidenceThreshold } from "@/utils/reply-tracker/generate-draft";
import type { ParsedMessage } from "@/utils/types";
import { getEmailAccountWithAi } from "@/utils/user/get";
import { createAiDraftForMcp, registerComposeTools } from "./compose-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/premium/limits", () => ({ assertHasAiAccess: vi.fn() }));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/reply-tracker/generate-draft", () => ({
  fetchMessagesAndGenerateDraftWithConfidenceThreshold: vi.fn(),
}));
vi.mock("@/utils/user/get", () => ({ getEmailAccountWithAi: vi.fn() }));
vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return { env: { ...actual.env } };
});

// The real env object is read-only; the mock above is a plain copy tests flip.
const mutableEnv = env as { NEXT_PUBLIC_AUTO_DRAFT_DISABLED?: boolean };
const logger = createTestLogger();
const emailAccount = {
  id: "acc-1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};
const provider = {
  getDraft: vi.fn(),
  getDraftReferenceForMessage: vi.fn(),
  getLatestMessageInThread: vi.fn(),
  draftEmail: vi.fn(),
  searchContacts: vi.fn(),
  getSendAsAddresses: vi.fn(),
  getSignatures: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount as never);
  vi.mocked(createEmailProvider).mockResolvedValue(provider as never);
});

describe("registerComposeTools", () => {
  it("registers the compose tools with read scope for lookups and write scope for changes", () => {
    const { scopes } = registerWithFakeServer();
    expect(scopes).toEqual({
      list_snippets: "mcp:read",
      create_snippet: "mcp:write",
      update_snippet: "mcp:write",
      delete_snippet: "mcp:write",
      list_signatures: "mcp:read",
      create_signature: "mcp:write",
      update_signature: "mcp:write",
      delete_signature: "mcp:write",
      create_ai_draft: "mcp:write",
      list_send_as_addresses: "mcp:read",
    });
  });

  it("refuses create_ai_draft without read access, before it reads the mailbox", async () => {
    const { handlers } = registerWithFakeServer(["mcp:write"]);

    await expect(
      handlers.create_ai_draft({ threadId: "thread-1" }),
    ).rejects.toThrow("Missing required permission: mcp:read");
    expect(resolveMcpEmailAccount).not.toHaveBeenCalled();
    expect(provider.getLatestMessageInThread).not.toHaveBeenCalled();
    expect(
      fetchMessagesAndGenerateDraftWithConfidenceThreshold,
    ).not.toHaveBeenCalled();
  });

  it("runs create_ai_draft with read and write access", async () => {
    vi.mocked(getEmailAccountWithAi).mockResolvedValue({
      id: "acc-1",
      email: "owner@example.com",
    } as never);
    provider.getLatestMessageInThread.mockResolvedValue(
      message("latest", "thread-1", { from: "ann@example.com" }),
    );
    vi.mocked(
      fetchMessagesAndGenerateDraftWithConfidenceThreshold,
    ).mockResolvedValue({ draft: null, confidence: null, attribution: null });
    const { handlers } = registerWithFakeServer(["mcp:read", "mcp:write"]);

    await expect(
      handlers.create_ai_draft({ threadId: "thread-1" }),
    ).resolves.toMatchObject({ drafted: false });
  });

  describe("when the deployment switches AI drafting off", () => {
    afterEach(() => {
      mutableEnv.NEXT_PUBLIC_AUTO_DRAFT_DISABLED = false;
    });

    it("offers no AI draft tool", () => {
      mutableEnv.NEXT_PUBLIC_AUTO_DRAFT_DISABLED = true;
      const { scopes } = registerWithFakeServer();
      expect(scopes).not.toHaveProperty("create_ai_draft");
      expect(scopes).toHaveProperty("create_snippet");
    });
  });

  it("accepts the shortcuts the shared snippet validator accepts", () => {
    const { configs } = registerWithFakeServer();
    const shortcut = z.object(configs.create_snippet.inputSchema).shape
      .shortcut as z.ZodType;
    const letters = (count: number) => "a".repeat(count);

    expect(shortcut.safeParse(`/${letters(40)}`).success).toBe(true);
    expect(shortcut.safeParse("//thanks").success).toBe(true);
    expect(shortcut.safeParse("Thanks-2").success).toBe(true);
    expect(shortcut.safeParse(letters(41)).success).toBe(false);
    expect(shortcut.safeParse("2fa").success).toBe(false);
    expect(shortcut.safeParse("/").success).toBe(false);
  });
});

describe("createAiDraftForMcp", () => {
  beforeEach(() => {
    vi.mocked(getEmailAccountWithAi).mockResolvedValue({
      id: "acc-1",
      email: "owner@example.com",
    } as never);
    provider.getLatestMessageInThread.mockResolvedValue(
      message("latest", "thread-1", { from: "ann@example.com" }),
    );
  });

  it("makes no draft when the thread needs no reply", async () => {
    vi.mocked(
      fetchMessagesAndGenerateDraftWithConfidenceThreshold,
    ).mockResolvedValue({ draft: null, confidence: null, attribution: null });

    const result = await createAiDraftForMcp({
      userId: "u1",
      threadId: "thread-1",
      logger,
    });

    expect(result).toMatchObject({ drafted: false });
    expect(provider.draftEmail).not.toHaveBeenCalled();
  });

  it("saves the AI text as a reply draft and returns who it goes to", async () => {
    vi.mocked(
      fetchMessagesAndGenerateDraftWithConfidenceThreshold,
    ).mockResolvedValue({
      draft: "Thanks, Thursday works.",
      confidence: null,
      attribution: null,
    });
    provider.draftEmail.mockResolvedValue({ draftId: "d9" });
    provider.getDraft.mockResolvedValue(
      draft({ to: "ann@example.com", cc: undefined }, "msg-d9"),
    );

    const result = await createAiDraftForMcp({
      userId: "u1",
      threadId: "thread-1",
      logger,
    });

    expect(provider.draftEmail).toHaveBeenCalledWith(
      expect.objectContaining({ id: "latest" }),
      { content: "Thanks, Thursday works." },
      "owner@example.com",
    );
    expect(result).toMatchObject({
      drafted: true,
      draftId: "d9",
      messageId: "msg-d9",
      threadId: "thread-1",
      replyToMessageId: "latest",
      to: "ann@example.com",
      sent: false,
    });
    expect(result).not.toHaveProperty("note");
  });

  it("returns the saved draft's ID when reading the draft back fails", async () => {
    vi.mocked(
      fetchMessagesAndGenerateDraftWithConfidenceThreshold,
    ).mockResolvedValue({
      draft: "Thanks, Thursday works.",
      confidence: null,
      attribution: null,
    });
    provider.draftEmail.mockResolvedValue({ draftId: "d11" });
    provider.getDraft.mockRejectedValue(new Error("Rate limited"));

    const result = await createAiDraftForMcp({
      userId: "u1",
      threadId: "thread-1",
      logger,
    });

    expect(result).toMatchObject({
      drafted: true,
      draftId: "d11",
      messageId: null,
      threadId: "thread-1",
      replyToMessageId: "latest",
      to: "ann@example.com",
      sent: false,
      note: expect.stringContaining("cc and bcc are unknown"),
    });
    expect(result).not.toHaveProperty("cc");
  });

  it("warns that the draft may be gone when the mailbox returns no draft", async () => {
    vi.mocked(
      fetchMessagesAndGenerateDraftWithConfidenceThreshold,
    ).mockResolvedValue({
      draft: "Thanks, Thursday works.",
      confidence: null,
      attribution: null,
    });
    provider.draftEmail.mockResolvedValue({ draftId: "d12" });
    provider.getDraft.mockResolvedValue(null);

    const result = await createAiDraftForMcp({
      userId: "u1",
      threadId: "thread-1",
      logger,
    });

    expect(result).toMatchObject({
      drafted: true,
      draftId: "d12",
      note: expect.stringContaining("deleted or sent since"),
    });
    expect(result.note).toContain("still exists");
    expect(result.note).not.toContain("The draft was saved");
  });

  it("replies to the message the text was written for, not an earlier read", async () => {
    vi.mocked(
      fetchMessagesAndGenerateDraftWithConfidenceThreshold,
    ).mockResolvedValue({
      draft: "Thanks, Friday works too.",
      confidence: null,
      attribution: null,
      replyTo: message("newer", "thread-1", { from: "bob@example.com" }),
    });
    provider.draftEmail.mockResolvedValue({ draftId: "d10" });
    provider.getDraft.mockResolvedValue(null);

    const result = await createAiDraftForMcp({
      userId: "u1",
      threadId: "thread-1",
      logger,
    });

    expect(provider.draftEmail).toHaveBeenCalledWith(
      expect.objectContaining({ id: "newer" }),
      { content: "Thanks, Friday works too." },
      "owner@example.com",
    );
    expect(result).toMatchObject({
      replyToMessageId: "newer",
      to: "bob@example.com",
    });
  });
});

function registerWithFakeServer(
  grantedScopes: string[] = ["mcp:read", "mcp:write"],
) {
  const scopes: Record<string, string> = {};
  const configs: Record<string, { inputSchema: z.ZodRawShape }> = {};
  const handlers: Record<
    string,
    (args: Record<string, unknown>) => Promise<Record<string, unknown>>
  > = {};
  const ctx = {
    server: {
      registerTool: (
        name: string,
        config: { inputSchema: z.ZodRawShape },
        handler: never,
      ) => {
        configs[name] = config;
        handlers[name] = handler;
      },
    },
    userId: "u1",
    scopes: grantedScopes,
    logger,
    runTool: (
      name: string,
      required: string,
      handler: (args: Record<string, unknown>) => Promise<unknown>,
    ) => {
      scopes[name] = required;
      return handler;
    },
  } as unknown as McpToolContext;
  registerComposeTools(ctx);
  return { scopes, handlers, configs };
}

function draft(
  headers: Partial<ParsedMessage["headers"]> = {},
  id = "msg-d1",
): ParsedMessage {
  const base = message(id, "thread-1", {
    from: "owner@example.com",
    to: "ann@example.com",
    cc: "bob@example.com",
    subject: "Re: Plans",
  });
  return {
    ...base,
    headers: { ...base.headers, ...headers },
    textHtml: "<p>See you</p>",
  };
}

function message(
  id: string,
  threadId: string,
  headers: Partial<ParsedMessage["headers"]> = {},
): ParsedMessage {
  return {
    id,
    threadId,
    snippet: "",
    historyId: "",
    inline: [],
    headers: {
      from: "someone@example.com",
      to: "owner@example.com",
      subject: "Plans",
      date: "2026-12-16T08:00:00.000Z",
      ...headers,
    } as ParsedMessage["headers"],
    subject: "Plans",
    date: "2026-12-16T08:00:00.000Z",
  };
}

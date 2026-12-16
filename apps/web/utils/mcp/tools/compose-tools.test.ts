import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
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
  });
});

function registerWithFakeServer() {
  const scopes: Record<string, string> = {};
  const handlers: Record<
    string,
    (args: Record<string, unknown>) => Promise<Record<string, unknown>>
  > = {};
  const ctx = {
    server: {
      registerTool: (name: string, _config: unknown, handler: never) => {
        handlers[name] = handler;
      },
    },
    userId: "u1",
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
  return { scopes, handlers };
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

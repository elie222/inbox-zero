import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { env } from "@/env";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { McpToolContext } from "@/utils/mcp/tools/context";
import {
  blockSender,
  listBlockedSenders,
  unblockSender,
} from "@/utils/senders/block";
import { registerBlockTools } from "./block-tools";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/env", async (importActual) => {
  const actual = await importActual<typeof import("@/env")>();
  return { env: { ...actual.env, MCP_MAILBOX_TOOLS_ENABLED: true } };
});
vi.mock("@/utils/mcp/account-selection", () => ({
  resolveMcpEmailAccount: vi.fn(),
}));
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/senders/block", () => ({
  blockSender: vi.fn(),
  listBlockedSenders: vi.fn(),
  unblockSender: vi.fn(),
}));

const logger = createTestLogger();
const emailAccount = {
  id: "acc-1",
  email: "owner@example.com",
  name: null,
  provider: "google",
};
const provider = { name: "google" };

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function register() {
  const tools = new Map<
    string,
    { scope: string; handler: Handler; spec?: unknown }
  >();
  const ctx = {
    server: {
      registerTool: vi.fn((name: string, spec: unknown, handler: Handler) => {
        tools.set(name, { ...tools.get(name)!, handler, spec });
      }),
    },
    userId: "user-1",
    scopes: ["mcp:read", "mcp:write"],
    logger,
    runTool: (name: string, scope: string, handler: Handler) => {
      tools.set(name, { scope, handler });
      return handler;
    },
  } as unknown as McpToolContext;
  registerBlockTools(ctx);
  return tools;
}

function setMailboxTools(enabled: boolean) {
  (env as { MCP_MAILBOX_TOOLS_ENABLED: boolean }).MCP_MAILBOX_TOOLS_ENABLED =
    enabled;
}

function call(name: string, args: Record<string, unknown>) {
  const tool = register().get(name);
  if (!tool) throw new Error(`Tool not registered: ${name}`);
  return tool.handler(args);
}

describe("registerBlockTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setMailboxTools(true);
    vi.mocked(resolveMcpEmailAccount).mockResolvedValue(emailAccount);
    vi.mocked(createEmailProvider).mockResolvedValue(provider as never);
  });

  it("registers every block tool with its scope", () => {
    const scopes = Object.fromEntries(
      [...register()].map(([name, { scope }]) => [name, scope]),
    );
    expect(scopes).toEqual({
      list_blocked_senders: "mcp:read",
      add_blocked_sender: "mcp:write",
      remove_blocked_sender: "mcp:write",
    });
  });

  it("registers nothing when the mailbox tools are off", () => {
    setMailboxTools(false);
    expect([...register().keys()]).toEqual([]);
  });

  it("marks blocking as destructive and listing as read-only", () => {
    const tools = register();
    const annotations = (name: string) =>
      (tools.get(name)?.spec as { annotations: Record<string, unknown> })
        .annotations;
    expect(annotations("add_blocked_sender")).toMatchObject({
      destructiveHint: true,
      readOnlyHint: false,
    });
    expect(annotations("remove_blocked_sender")).toMatchObject({
      destructiveHint: false,
      readOnlyHint: false,
    });
    expect(annotations("list_blocked_senders")).toMatchObject({
      readOnlyHint: true,
    });
  });

  it("add_blocked_sender blocks through the shared helper", async () => {
    vi.mocked(blockSender).mockResolvedValue({
      id: "b1",
      kind: "domain",
      value: "example.org",
      createdAt: "2026-12-01T00:00:00.000Z",
      alreadyBlocked: false,
      movesTo: "trash",
      matchesLongerDomains: false,
    });

    const result = await call("add_blocked_sender", {
      value: "news@example.org",
      kind: "domain",
    });

    expect(blockSender).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
      ownEmail: "owner@example.com",
      emailProvider: provider,
      value: "news@example.org",
      kind: "domain",
      logger,
    });
    expect(result).toMatchObject({
      emailAccount,
      blocked: { id: "b1", value: "example.org" },
    });
  });

  it("add_blocked_sender's description warns about Outlook's text match for domains", () => {
    const tools = register();
    const spec = tools.get("add_blocked_sender")?.spec as {
      description: string;
    };
    expect(spec.description).toContain("matchesLongerDomains");
    expect(spec.description).toContain("adds no second filter");
  });

  it("add_blocked_sender leaves the kind to the helper when not given", async () => {
    vi.mocked(blockSender).mockResolvedValue({} as never);
    await call("add_blocked_sender", { value: "a@example.org", kind: "bogus" });
    expect(blockSender).toHaveBeenCalledWith(
      expect.objectContaining({ kind: undefined }),
    );
  });

  it("add_blocked_sender needs a value", async () => {
    await expect(call("add_blocked_sender", {})).rejects.toThrow(
      "Give the address or domain to block.",
    );
    expect(blockSender).not.toHaveBeenCalled();
  });

  it("remove_blocked_sender unblocks by id or value", async () => {
    vi.mocked(unblockSender).mockResolvedValue({
      id: "b1",
      kind: "address",
      value: "a@example.org",
      createdAt: "2026-12-01T00:00:00.000Z",
    });

    await call("remove_blocked_sender", { id: "b1" });
    expect(unblockSender).toHaveBeenCalledWith({
      emailAccountId: "acc-1",
      emailProvider: provider,
      id: "b1",
      value: undefined,
      logger,
    });

    await expect(call("remove_blocked_sender", {})).rejects.toThrow(
      "Give the block's id or the blocked value.",
    );
  });

  it("list_blocked_senders reads the account's blocks without the provider", async () => {
    vi.mocked(listBlockedSenders).mockResolvedValue([]);
    const result = await call("list_blocked_senders", {
      emailAddress: "owner@example.com",
    });
    expect(resolveMcpEmailAccount).toHaveBeenCalledWith({
      userId: "user-1",
      emailAccountId: undefined,
      emailAddress: "owner@example.com",
    });
    expect(createEmailProvider).not.toHaveBeenCalled();
    expect(result).toEqual({ emailAccount, blockedSenders: [] });
  });
});

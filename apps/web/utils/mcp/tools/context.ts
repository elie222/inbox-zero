import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createEmailProvider } from "@/utils/email/provider";
import type { Logger } from "@/utils/logger";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import type { MCP_SCOPES } from "@/utils/mcp/config";
import { assertHasAiAccess } from "@/utils/premium/limits";
import prisma from "@/utils/prisma";

// What every tool group module receives from handleMcpServerRequest. runTool
// checks the scope and logs the call, so a module only registers tools and
// calls the same helpers the app's own routes and actions call.

export type McpToolResultData = Record<string, unknown>;

export type McpToolContext = {
  server: McpServer;
  userId: string;
  /** Permissions the client was granted, for tools whose scope depends on input. */
  scopes: readonly string[];
  logger: Logger;
  runTool: (
    name: string,
    required: (typeof MCP_SCOPES)[number],
    handler: (args: Record<string, unknown>) => Promise<McpToolResultData>,
  ) => (args: Record<string, unknown>) => Promise<CallToolResult>;
};

export const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};
export const mailboxReadAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: true,
};
export const mailboxWriteAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: true,
};
export const mailboxDestructiveAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: true,
};
export const settingsWriteAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};
export const settingsDestructiveAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
};

export function optionalString(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

export function optionalStringArray(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : undefined;
}

export function accountSelector(args: Record<string, unknown>) {
  return {
    emailAccountId: optionalString(args.emailAccountId),
    emailAddress: optionalString(args.emailAddress),
  };
}

export async function resolveMcpMailbox({
  userId,
  logger,
  emailAccountId,
  emailAddress,
}: {
  userId: string;
  logger: Logger;
  emailAccountId?: string;
  emailAddress?: string;
}) {
  const emailAccount = await resolveMcpEmailAccount({
    userId,
    emailAccountId,
    emailAddress,
  });
  const provider = await createEmailProvider({
    emailAccountId: emailAccount.id,
    provider: emailAccount.provider,
    logger,
  });
  return { emailAccount, provider };
}

// Tools that run the model check AI access as the app's own AI routes do,
// before they touch the mailbox, so a plan without AI cannot spend credits
// through MCP.
export async function assertMcpAiAccess(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { aiApiKey: true },
  });
  await assertHasAiAccess({ userId, hasUserApiKey: !!user?.aiApiKey });
}

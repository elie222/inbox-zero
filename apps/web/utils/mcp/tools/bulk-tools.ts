import { z } from "zod";
import { env } from "@/env";
import {
  ageToCutoff,
  GET_ME_TO_ZERO_AGES,
  type GetMeToZeroAge,
} from "@/utils/bulk-actions/ages";
import { countInboxOlderThan } from "@/utils/bulk-actions/count";
import { startGetMeToZero, undoBulkRun } from "@/utils/bulk-actions/runs";
import type { Logger } from "@/utils/logger";
import { notifyMailboxChanged } from "@/utils/mailbox-push";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  type McpToolContext,
  mailboxDestructiveAnnotations,
  mailboxWriteAnnotations,
  optionalString,
  resolveMcpMailbox,
} from "@/utils/mcp/tools/context";
import {
  MOVE_SCOPES,
  type MoveScope,
  moveToSplit,
  SPLIT_TARGETS,
  type SplitTarget,
} from "@/utils/split-inbox/move-to-split";

// Superhuman's Get Me To Zero, its undo from Bulk Actions, and Move to
// Important / Move to Other. Each calls the helper the mail screen uses.

const AGE_WORDS: Record<GetMeToZeroAge, string> = {
  "1d": "1 day",
  "1w": "1 week",
  "2w": "2 weeks",
  "1m": "1 month",
  "3m": "3 months",
  "6m": "6 months",
  "1y": "1 year",
};

const archiveOlderThanInputShape = {
  ...mcpAccountSelectorShape,
  age: z
    .enum(GET_ME_TO_ZERO_AGES)
    .describe(
      "Archive inbox conversations whose newest inbox mail is older than this: 1d, 1w, 2w, 1m, 3m, 6m or 1y.",
    ),
  includeStarred: z
    .boolean()
    .optional()
    .describe("Also archive starred conversations. Default false keeps them."),
  dryRun: z
    .boolean()
    .optional()
    .describe(
      "true only counts the conversations and changes nothing. Count first and confirm with the user before a real run.",
    ),
};

const restoreBulkArchiveInputShape = {
  ...mcpAccountSelectorShape,
  batchId: z
    .string()
    .trim()
    .min(1)
    .describe("The batchId archive_older_than returned."),
};

const moveToSplitInputShape = {
  ...mcpAccountSelectorShape,
  target: z
    .enum(SPLIT_TARGETS)
    .describe(
      "important (Gmail's Important, Outlook's Focused) or other (Outlook's Other).",
    ),
  by: z
    .enum(MOVE_SCOPES)
    .describe(
      "thread moves one conversation; sender and domain also sort that sender's or domain's future mail and re-sort their inbox mail.",
    ),
  threadId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Thread ID from search_inbox. Required for by: thread; for sender or domain it names whose mail, unless sender is given.",
    ),
  sender: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .optional()
    .describe(
      "A sender address (by: sender) or an address or domain such as example.com (by: domain), instead of a threadId.",
    ),
};

export function registerBulkTools({
  server,
  userId,
  logger,
  runTool,
}: McpToolContext) {
  if (!env.MCP_MAILBOX_TOOLS_ENABLED) return;

  server.registerTool(
    "archive_older_than",
    {
      title: "Archive inbox mail older than an age (Get Me To Zero)",
      description:
        "Superhuman's Get Me To Zero: archive every inbox conversation whose newest inbox mail is older than age, skipping starred ones unless includeStarred is true. dryRun: true returns only the count. A real run works in the background and returns a batchId; restore_bulk_archive with that batchId puts every archived conversation back, for 7 days.",
      inputSchema: archiveOlderThanInputShape,
      annotations: {
        ...mailboxDestructiveAnnotations,
        title: "Archive inbox mail older than an age (Get Me To Zero)",
      },
    },
    runTool("archive_older_than", "mcp:write", async (args) =>
      archiveOlderThanForMcp({
        userId,
        logger,
        age: parseAge(args.age),
        includeStarred: args.includeStarred === true,
        dryRun: args.dryRun === true,
        ...accountSelector(args),
      }),
    ),
  );

  server.registerTool(
    "restore_bulk_archive",
    {
      title: "Undo a bulk archive",
      description:
        "Undo an archive_older_than run (Superhuman's Bulk Actions undo): every conversation it archived returns to the inbox, in the background. Works for 7 days after the run. A run still going stops first.",
      inputSchema: restoreBulkArchiveInputShape,
      annotations: { ...mailboxWriteAnnotations, title: "Undo a bulk archive" },
    },
    runTool("restore_bulk_archive", "mcp:write", async (args) =>
      restoreBulkArchiveForMcp({
        userId,
        logger,
        batchId: optionalString(args.batchId) ?? "",
        ...accountSelector(args),
      }),
    ),
  );

  server.registerTool(
    "move_to_split",
    {
      title: "Move to Important or Other",
      description:
        "Superhuman's Move to Important / Move to Other. by: thread moves one conversation. by: sender or by: domain adds a rule so their future mail lands there (Gmail: always or never mark as important; Outlook: Focused or Other override, by sender address only) and re-sorts up to 2,000 of their inbox messages.",
      inputSchema: moveToSplitInputShape,
      annotations: {
        ...mailboxWriteAnnotations,
        title: "Move to Important or Other",
      },
    },
    runTool("move_to_split", "mcp:write", async (args) =>
      moveToSplitForMcp({
        userId,
        logger,
        target: parseEnum(args.target, SPLIT_TARGETS, "target"),
        by: parseEnum(args.by, MOVE_SCOPES, "by"),
        threadId: optionalString(args.threadId),
        sender: optionalString(args.sender),
        ...accountSelector(args),
      }),
    ),
  );
}

type AccountSelector = { emailAccountId?: string; emailAddress?: string };

export async function archiveOlderThanForMcp({
  userId,
  logger,
  age,
  includeStarred,
  dryRun,
  ...selector
}: AccountSelector & {
  userId: string;
  logger: Logger;
  age: GetMeToZeroAge;
  includeStarred: boolean;
  dryRun: boolean;
}) {
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });
  const cutoff = ageToCutoff(age);
  if (dryRun) {
    const { count, complete } = await countInboxOlderThan({
      emailProvider: provider,
      cutoff,
      includeStarred,
    });
    return {
      emailAccount: emailAccount.email,
      dryRun: true,
      age,
      olderThan: cutoff.toISOString(),
      includeStarred,
      ...(complete ? { count } : { count: null, tooManyToCount: true }),
    };
  }

  const { runId } = await startGetMeToZero({
    emailAccountId: emailAccount.id,
    age,
    includeStarred,
    description: `Get Me To Zero: older than ${AGE_WORDS[age]}`,
    logger,
  });
  return {
    emailAccount: emailAccount.email,
    batchId: runId,
    status: "running",
    age,
    olderThan: cutoff.toISOString(),
    includeStarred,
    note: "Archiving runs in the background. restore_bulk_archive with this batchId undoes it for 7 days.",
  };
}

export async function restoreBulkArchiveForMcp({
  userId,
  logger,
  batchId,
  ...selector
}: AccountSelector & { userId: string; logger: Logger; batchId: string }) {
  if (!batchId)
    throw new Error("Give the batchId archive_older_than returned.");
  const { emailAccount } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });
  const result = await undoBulkRun({
    emailAccountId: emailAccount.id,
    runId: batchId,
    logger,
  });
  return {
    emailAccount: emailAccount.email,
    batchId: result.runId,
    status: result.status,
    note: "The archived conversations return to the inbox in the background.",
  };
}

export async function moveToSplitForMcp({
  userId,
  logger,
  target,
  by,
  threadId,
  sender,
  ...selector
}: AccountSelector & {
  userId: string;
  logger: Logger;
  target: SplitTarget;
  by: MoveScope;
  threadId?: string;
  sender?: string;
}) {
  if (by === "thread" && !threadId)
    throw new Error("Give the threadId of the conversation to move.");
  if (by !== "thread" && !threadId && !sender)
    throw new Error("Give a threadId or a sender.");
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    ...selector,
  });
  const result = await moveToSplit({
    emailAccountId: emailAccount.id,
    emailProvider: provider,
    ownerEmail: emailAccount.email,
    target,
    scope: by,
    threadId,
    sender,
  });
  await notifyMailboxChanged({ emailAccountId: emailAccount.id, logger });
  return { emailAccount: emailAccount.email, ...result };
}

function parseAge(value: unknown): GetMeToZeroAge {
  return parseEnum(value, GET_ME_TO_ZERO_AGES, "age");
}

function parseEnum<T extends string>(
  value: unknown,
  options: readonly T[],
  name: string,
): T {
  if (
    typeof value === "string" &&
    (options as readonly string[]).includes(value)
  )
    return value as T;
  throw new Error(`Set ${name} to one of: ${options.join(", ")}.`);
}

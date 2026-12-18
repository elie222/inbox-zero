import { z } from "zod";
import { env } from "@/env";
import { DraftReplyConfidence } from "@/generated/prisma/enums";
import {
  createSignatureBody,
  updateSignatureBody,
} from "@/utils/actions/signature.validation";
import {
  createSnippetBody,
  updateSnippetBody,
} from "@/utils/actions/snippet.validation";
import {
  createSignature,
  deleteSignature,
  updateSignature,
} from "@/utils/email/signature-store";
import type { Logger } from "@/utils/logger";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import {
  accountSelector,
  assertMcpAiAccess,
  type McpToolContext,
  mailboxReadAnnotations,
  mailboxWriteAnnotations,
  readOnlyAnnotations,
  resolveMcpMailbox,
  settingsDestructiveAnnotations,
  settingsWriteAnnotations,
} from "@/utils/mcp/tools/context";
import prisma from "@/utils/prisma";
import { fetchMessagesAndGenerateDraftWithConfidenceThreshold } from "@/utils/reply-tracker/generate-draft";
import { deleteSnippet } from "@/utils/snippets/snippet-store";
import {
  createSnippetWithAttachments,
  decodeBase64Attachment,
  prepareSnippetAttachment,
  updateSnippetWithAttachments,
} from "@/utils/snippets/snippet-attachments";
import { SNIPPET_ATTACHMENT_LIMITS } from "@/utils/snippets/snippet-attachment-limits";
import { SNIPPET_SHORTCUT_MAX_LENGTH } from "@/utils/snippets/snippet-shortcut";
import { getEmailAccountWithAi } from "@/utils/user/get";

// Compose helpers for MCP clients: snippets, signatures, an AI-written reply
// draft and the addresses a draft can be sent from. Nothing here sends.

export const composeToolsInstructions = env.NEXT_PUBLIC_AUTO_DRAFT_DISABLED
  ? "Snippet and signature tools manage composer text."
  : "create_ai_draft has the assistant write a reply draft into a thread; snippet and signature tools manage composer text.";

// The same limits as the shared validator, which drops leading slashes and
// lowercases before it checks the length.
const snippetShortcutPattern = new RegExp(
  `^/*[A-Za-z][A-Za-z0-9-]{0,${SNIPPET_SHORTCUT_MAX_LENGTH - 1}}$`,
);

const snippetFields = {
  shortcut: z
    .string()
    .trim()
    .regex(snippetShortcutPattern)
    .describe(
      `Name typed after / in the composer: a letter, then letters, numbers and hyphens, at most ${SNIPPET_SHORTCUT_MAX_LENGTH} characters. A leading / is optional and not counted. Stored in lowercase.`,
    ),
  content: z
    .string()
    .trim()
    .min(1)
    .max(10_000)
    .describe(
      "Text the snippet inserts. Variables filled on insert: {first_name}, {last_name}, {full_name} and {email} of the first To recipient, {my_first_name} of the sender, {date} for today. Any other {name} asks the user for a value when the snippet is inserted.",
    ),
  subject: z
    .string()
    .trim()
    .max(998)
    .nullish()
    .describe(
      "Subject the snippet puts on a draft whose subject is empty. Empty clears it; leave out to keep it.",
    ),
  to: z
    .string()
    .trim()
    .max(2000)
    .nullish()
    .describe(
      "Comma-separated addresses the snippet adds to To. Empty clears them; leave out to keep them.",
    ),
  cc: z
    .string()
    .trim()
    .max(2000)
    .nullish()
    .describe("Comma-separated addresses the snippet adds to Cc."),
  bcc: z
    .string()
    .trim()
    .max(2000)
    .nullish()
    .describe("Comma-separated addresses the snippet adds to Bcc."),
  attachments: z
    .array(
      z.object({
        filename: z.string().trim().min(1).max(255),
        mimeType: z.string().trim().max(255).optional(),
        contentBase64: z.string().min(1).describe("The file, base64-encoded."),
      }),
    )
    .max(SNIPPET_ATTACHMENT_LIMITS.maxFiles)
    .optional()
    .describe(
      `Files to add to the snippet; they are attached to every draft it is inserted into. At most ${SNIPPET_ATTACHMENT_LIMITS.maxFiles} files, each under 3 MB.`,
    ),
};

type SnippetAttachmentInput = {
  filename: string;
  mimeType?: string;
  contentBase64: string;
};

// Decodes every file and checks it on its own before anything is stored.
// The snippet and its files are then written in one transaction, so a file
// over the count or total limit fails the call without leaving a half-made
// or half-changed snippet.
function decodeSnippetAttachments(attachments?: SnippetAttachmentInput[]) {
  return (attachments ?? []).map((attachment) =>
    prepareSnippetAttachment({
      filename: attachment.filename,
      mimeType: attachment.mimeType || "application/octet-stream",
      content: decodeBase64Attachment(attachment.contentBase64),
    }),
  );
}

const signatureFields = {
  name: z.string().trim().min(1).max(100).describe("Signature name."),
  html: z
    .string()
    .trim()
    .min(1)
    .max(10_000)
    .describe("Signature as HTML (plain text also works)."),
};

export function registerComposeTools({
  server,
  userId,
  scopes,
  logger,
  runTool,
}: McpToolContext) {
  server.registerTool(
    "list_snippets",
    {
      title: "List snippets",
      description:
        "List the mailbox's snippets: saved text inserted by typing / or ; and the shortcut in the composer (Superhuman's snippets), with the subject, recipients and files each one brings into a draft. Use their content when writing a draft.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...readOnlyAnnotations, title: "List snippets" },
    },
    runTool("list_snippets", "mcp:read", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const snippets = await prisma.snippet.findMany({
        where: { emailAccountId: emailAccount.id },
        orderBy: { shortcut: "asc" },
        select: {
          id: true,
          shortcut: true,
          content: true,
          subject: true,
          to: true,
          cc: true,
          bcc: true,
          attachments: {
            orderBy: { createdAt: "asc" },
            select: { id: true, filename: true, mimeType: true, size: true },
          },
        },
      });
      return { emailAccount, snippets };
    }),
  );

  server.registerTool(
    "create_snippet",
    {
      title: "Create snippet",
      description: "Save a new snippet. A shortcut already in use is an error.",
      inputSchema: { ...mcpAccountSelectorShape, ...snippetFields },
      annotations: { ...settingsWriteAnnotations, title: "Create snippet" },
    },
    runTool("create_snippet", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const input = createSnippetBody.parse(args);
      const files = decodeSnippetAttachments(
        args.attachments as SnippetAttachmentInput[] | undefined,
      );
      const { snippet, attachments } = await createSnippetWithAttachments({
        emailAccountId: emailAccount.id,
        snippet: input,
        files,
      });
      return {
        emailAccount,
        snippet: {
          id: snippet.id,
          shortcut: snippet.shortcut,
          content: snippet.content,
          subject: snippet.subject,
          to: snippet.to,
          cc: snippet.cc,
          bcc: snippet.bcc,
          attachments,
        },
      };
    }),
  );

  server.registerTool(
    "update_snippet",
    {
      title: "Update snippet",
      description:
        "Replace a snippet's shortcut and content by its id from list_snippets. Give both; list_snippets shows the current values. Subject and recipients change only when given (empty clears them). attachments adds files; removeAttachmentIds removes files by their id from list_snippets.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string().trim().min(1).describe("Snippet ID from list_snippets."),
        ...snippetFields,
        removeAttachmentIds: z
          .array(z.string().trim().min(1))
          .max(20)
          .optional()
          .describe(
            "IDs of the snippet's files to remove, from list_snippets.",
          ),
      },
      annotations: { ...settingsWriteAnnotations, title: "Update snippet" },
    },
    runTool("update_snippet", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const input = updateSnippetBody.parse(args);
      const files = decodeSnippetAttachments(
        args.attachments as SnippetAttachmentInput[] | undefined,
      );
      const removeIds = Array.isArray(args.removeAttachmentIds)
        ? args.removeAttachmentIds.map(String)
        : [];
      const { attachmentsAdded } = await updateSnippetWithAttachments({
        emailAccountId: emailAccount.id,
        snippet: input,
        files,
        removeAttachmentIds: removeIds,
      });
      return {
        emailAccount,
        snippet: input,
        attachmentsAdded,
        attachmentsRemoved: removeIds,
        updated: true,
      };
    }),
  );

  server.registerTool(
    "delete_snippet",
    {
      title: "Delete snippet",
      description:
        "Delete a snippet by its id from list_snippets. It cannot be restored.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string().trim().min(1).describe("Snippet ID from list_snippets."),
      },
      annotations: {
        ...settingsDestructiveAnnotations,
        title: "Delete snippet",
      },
    },
    runTool("delete_snippet", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const id = String(args.id);
      await deleteSnippet({ emailAccountId: emailAccount.id, id });
      return { emailAccount, id, deleted: true };
    }),
  );

  server.registerTool(
    "list_signatures",
    {
      title: "List signatures",
      description:
        "List the signatures the composer can add: those saved in Inbox Zero (with ids for update_signature and delete_signature), the account's default signature, and the signatures set in the mailbox provider (Gmail send-as or Outlook).",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...mailboxReadAnnotations, title: "List signatures" },
    },
    runTool("list_signatures", "mcp:read", async (args) => {
      const { emailAccount, provider } = await resolveMcpMailbox({
        userId,
        logger,
        ...accountSelector(args),
      });
      const [stored, mailboxSignatures] = await Promise.all([
        prisma.emailAccount.findUnique({
          where: { id: emailAccount.id },
          select: {
            signature: true,
            emailSignatures: {
              orderBy: { name: "asc" },
              select: { id: true, name: true, html: true },
            },
          },
        }),
        provider.getSignatures(),
      ]);
      return {
        emailAccount,
        defaultSignature: stored?.signature || null,
        signatures: stored?.emailSignatures ?? [],
        mailboxSignatures: mailboxSignatures.map((signature) => ({
          email: signature.email,
          displayName: signature.displayName,
          isDefault: signature.isDefault,
          html: signature.signature,
        })),
      };
    }),
  );

  server.registerTool(
    "create_signature",
    {
      title: "Create signature",
      description:
        "Save a new named signature in Inbox Zero for the composer to offer. A name already in use is an error. Does not change the provider's own signature.",
      inputSchema: { ...mcpAccountSelectorShape, ...signatureFields },
      annotations: { ...settingsWriteAnnotations, title: "Create signature" },
    },
    runTool("create_signature", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const input = createSignatureBody.parse(args);
      const signature = await createSignature({
        emailAccountId: emailAccount.id,
        ...input,
      });
      return { emailAccount, signature };
    }),
  );

  server.registerTool(
    "update_signature",
    {
      title: "Update signature",
      description:
        "Replace a saved signature's name and HTML by its id from list_signatures. Give both.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z
          .string()
          .trim()
          .min(1)
          .describe("Signature ID from list_signatures."),
        ...signatureFields,
      },
      annotations: { ...settingsWriteAnnotations, title: "Update signature" },
    },
    runTool("update_signature", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const input = updateSignatureBody.parse(args);
      await updateSignature({ emailAccountId: emailAccount.id, ...input });
      return { emailAccount, signature: input, updated: true };
    }),
  );

  server.registerTool(
    "delete_signature",
    {
      title: "Delete signature",
      description:
        "Delete a signature saved in Inbox Zero by its id from list_signatures. It cannot be restored. Provider signatures are not affected.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z
          .string()
          .trim()
          .min(1)
          .describe("Signature ID from list_signatures."),
      },
      annotations: {
        ...settingsDestructiveAnnotations,
        title: "Delete signature",
      },
    },
    runTool("delete_signature", "mcp:write", async (args) => {
      const emailAccount = await resolveMcpEmailAccount({
        userId,
        ...accountSelector(args),
      });
      const id = String(args.id);
      await deleteSignature({ emailAccountId: emailAccount.id, id });
      return { emailAccount, id, deleted: true };
    }),
  );

  // A deployment that switches AI drafting off gets no AI draft tool, as the
  // in-app assistant then offers no draft replies either.
  if (!env.NEXT_PUBLIC_AUTO_DRAFT_DISABLED)
    server.registerTool(
      "create_ai_draft",
      {
        title: "Create AI draft",
        description:
          "Have Inbox Zero's AI write a reply to the latest message in a thread, using the user's writing style, knowledge base and past mail, and save it as a mailbox draft in that thread. Never sends. Needs the mcp:read permission as well as mcp:write, because it reads the thread and returns text written from it. When the latest message needs no answer from the user (for example they sent it), no draft is made and drafted is false. Returns draftId, messageId, threadId, the recipients and the text, so it can be checked, changed with update_draft or sent with send_email (draftId) once the user confirms.",
        inputSchema: {
          ...mcpAccountSelectorShape,
          threadId: z
            .string()
            .trim()
            .min(1)
            .describe("Thread ID from search_inbox or read_thread."),
        },
        annotations: { ...mailboxWriteAnnotations, title: "Create AI draft" },
      },
      runTool("create_ai_draft", "mcp:write", async (args) => {
        // The reply is written from the thread and returned with its
        // recipients, so a write-only grant must not read mail through it.
        if (!scopes.includes("mcp:read"))
          throw new Error(
            "Missing required permission: mcp:read (create_ai_draft reads the thread to write the reply).",
          );
        return createAiDraftForMcp({
          userId,
          threadId: String(args.threadId),
          ...accountSelector(args),
          logger,
        });
      }),
    );

  server.registerTool(
    "list_send_as_addresses",
    {
      title: "List send-as addresses",
      description:
        "List the addresses this mailbox can send from (Gmail send-as aliases, or the Outlook address), with display names and which is the default.",
      inputSchema: mcpAccountSelectorShape,
      annotations: {
        ...mailboxReadAnnotations,
        title: "List send-as addresses",
      },
    },
    runTool("list_send_as_addresses", "mcp:read", async (args) => {
      const { emailAccount, provider } = await resolveMcpMailbox({
        userId,
        logger,
        ...accountSelector(args),
      });
      return { emailAccount, addresses: await provider.getSendAsAddresses() };
    }),
  );
}

export async function createAiDraftForMcp({
  userId,
  threadId,
  emailAccountId,
  emailAddress,
  logger,
}: {
  userId: string;
  threadId: string;
  emailAccountId?: string;
  emailAddress?: string;
  logger: Logger;
}) {
  await assertMcpAiAccess(userId);
  const { emailAccount, provider } = await resolveMcpMailbox({
    userId,
    logger,
    emailAccountId,
    emailAddress,
  });
  const [accountWithAi, latest] = await Promise.all([
    getEmailAccountWithAi({ emailAccountId: emailAccount.id }),
    provider.getLatestMessageInThread(threadId),
  ]);
  if (!accountWithAi) throw new Error("Email account not found.");
  if (!latest) throw new Error("Thread not found in the selected mailbox.");

  const result = await fetchMessagesAndGenerateDraftWithConfidenceThreshold(
    accountWithAi,
    threadId,
    provider,
    undefined,
    logger,
    DraftReplyConfidence.ALL_EMAILS,
  );
  if (result.draft == null) {
    return {
      emailAccount,
      threadId,
      drafted: false,
      note: "The latest message in this thread needs no reply from the user, so no draft was made. Use create_draft with replyToMessageId to write one anyway.",
    };
  }

  // Reply to the message the text was written for: a message that arrived
  // after the first read must not get a draft meant for the one before it.
  const replyTo = result.replyTo ?? latest;
  const { draftId } = await provider.draftEmail(
    replyTo,
    { content: result.draft },
    emailAccount.email,
  );
  if (!draftId) throw new Error("Mailbox draft could not be created.");
  logger.info("MCP AI draft created", { emailAccountId: emailAccount.id });
  // The draft is saved by now, so a failed read of its details must not hide
  // its ID; the reply's own headers stand in for them.
  const saved = await provider.getDraft(draftId).catch((error) => {
    logger.warn("Could not read the new AI draft", { error });
    return null;
  });

  return {
    emailAccount,
    drafted: true,
    draftId,
    messageId: saved?.id ?? null,
    threadId: saved?.threadId ?? threadId,
    replyToMessageId: replyTo.id,
    to:
      saved?.headers.to ?? replyTo.headers["reply-to"] ?? replyTo.headers.from,
    ...(saved?.headers.cc && { cc: saved.headers.cc }),
    ...(saved?.headers.bcc && { bcc: saved.headers.bcc }),
    subject: saved?.headers.subject ?? null,
    body: result.draft,
    sent: false,
    // Without the saved draft, a missing cc would read as a draft with none.
    // getDraft also returns nothing for a draft deleted or sent since.
    ...(!saved && {
      note: "The mailbox did not return the new draft: reading it failed, or it was deleted or sent since. to is taken from the message replied to, and cc and bcc are unknown. Check with list_drafts that the draft still exists, and its recipients, before sending.",
    }),
  };
}

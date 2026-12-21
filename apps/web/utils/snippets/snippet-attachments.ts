import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import { SafeError } from "@/utils/error";
import prisma from "@/utils/prisma";
import { createSnippet, updateSnippet } from "@/utils/snippets/snippet-store";
import {
  SNIPPET_ATTACHMENT_LIMITS,
  type SnippetAttachmentSummary,
} from "@/utils/snippets/snippet-attachment-limits";

// These values reach MIME headers when the file is attached to a draft, so
// anything that could break out of a header line is rejected.
const CONTROL_CHARACTER = /\p{Cc}/u;
const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+$/u;

export const snippetAttachmentMetadataSchema = z.object({
  filename: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .refine((value) => !CONTROL_CHARACTER.test(value), {
      message: "The file name is invalid.",
    }),
  mimeType: z
    .string()
    .trim()
    .max(255)
    .regex(MIME_TYPE)
    .catch("application/octet-stream"),
});
export type SnippetAttachmentMetadata = z.infer<
  typeof snippetAttachmentMetadataSchema
>;

const SUMMARY_SELECT = {
  id: true,
  filename: true,
  mimeType: true,
  size: true,
} as const;

// Long enough for a few megabytes of bytea; the default 5 seconds is not.
const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

type SnippetTransaction = Pick<
  PrismaClient,
  "$queryRaw" | "snippet" | "snippetAttachment"
>;

export type SnippetAttachmentFile = {
  filename: string;
  mimeType: string;
  content: Uint8Array;
};

/** Checks one file on its own: name, type, empty, and the per-file size. */
export function prepareSnippetAttachment(
  file: SnippetAttachmentFile,
): SnippetAttachmentFile {
  const parsed = snippetAttachmentMetadataSchema.safeParse({
    filename: file.filename,
    mimeType: file.mimeType,
  });
  if (!parsed.success)
    throw new SafeError(`The file name "${file.filename}" is invalid.`);
  if (file.content.byteLength === 0)
    throw new SafeError(`${parsed.data.filename} is empty.`);
  if (file.content.byteLength > SNIPPET_ATTACHMENT_LIMITS.maxFileBytes)
    throw new SafeError(
      `Snippet files can be ${formatMegabytes(SNIPPET_ATTACHMENT_LIMITS.maxFileBytes)} at most.`,
    );
  return { ...parsed.data, content: file.content };
}

/** The count and total limits for the files a snippet keeps plus the new ones. */
export function checkSnippetAttachmentLimits({
  kept,
  added,
}: {
  kept: { size: number }[];
  added: { content: Uint8Array }[];
}) {
  if (kept.length + added.length > SNIPPET_ATTACHMENT_LIMITS.maxFiles)
    throw new SafeError(
      `A snippet can carry ${SNIPPET_ATTACHMENT_LIMITS.maxFiles} files at most.`,
    );
  const total =
    kept.reduce((sum, item) => sum + item.size, 0) +
    added.reduce((sum, item) => sum + item.content.byteLength, 0);
  if (total > SNIPPET_ATTACHMENT_LIMITS.maxTotalBytes)
    throw new SafeError(
      `A snippet's files can add up to ${formatMegabytes(SNIPPET_ATTACHMENT_LIMITS.maxTotalBytes)} at most.`,
    );
}

/** Adds one file from the snippet form. */
export async function addSnippetAttachment({
  emailAccountId,
  snippetId,
  filename,
  mimeType,
  content,
}: {
  emailAccountId: string;
  snippetId: string;
} & SnippetAttachmentFile): Promise<SnippetAttachmentSummary> {
  const file = prepareSnippetAttachment({ filename, mimeType, content });
  const [added] = await prisma.$transaction(
    (tx) =>
      changeSnippetAttachments(tx, {
        emailAccountId,
        snippetId,
        add: [file],
      }),
    TRANSACTION_OPTIONS,
  );
  return added;
}

/**
 * A new snippet with its files, all stored or none: a file over a limit
 * leaves no half-made snippet behind.
 */
export async function createSnippetWithAttachments({
  emailAccountId,
  snippet,
  files,
}: {
  emailAccountId: string;
  snippet: Omit<Parameters<typeof createSnippet>[0], "emailAccountId" | "db">;
  files: SnippetAttachmentFile[];
}) {
  const add = files.map(prepareSnippetAttachment);
  checkSnippetAttachmentLimits({ kept: [], added: add });
  return prisma.$transaction(async (tx) => {
    const created = await createSnippet({ ...snippet, emailAccountId, db: tx });
    const attachments = await changeSnippetAttachments(tx, {
      emailAccountId,
      snippetId: created.id,
      add,
    });
    return { snippet: created, attachments };
  }, TRANSACTION_OPTIONS);
}

/**
 * Changes a snippet and its files together: when a removal or an added file
 * fails, the snippet keeps its old content and files.
 */
export async function updateSnippetWithAttachments({
  emailAccountId,
  snippet,
  files,
  removeAttachmentIds,
}: {
  emailAccountId: string;
  snippet: Omit<Parameters<typeof updateSnippet>[0], "emailAccountId" | "db">;
  files: SnippetAttachmentFile[];
  removeAttachmentIds: string[];
}) {
  const add = files.map(prepareSnippetAttachment);
  checkSnippetAttachmentLimits({ kept: [], added: add });
  return prisma.$transaction(async (tx) => {
    await updateSnippet({ ...snippet, emailAccountId, db: tx });
    const attachmentsAdded = await changeSnippetAttachments(tx, {
      emailAccountId,
      snippetId: snippet.id,
      add,
      remove: removeAttachmentIds,
    });
    return { attachmentsAdded };
  }, TRANSACTION_OPTIONS);
}

// Locks the snippet row first, so two uploads at once are checked one after
// the other against the limits and cannot both slip under them.
async function changeSnippetAttachments(
  tx: SnippetTransaction,
  {
    emailAccountId,
    snippetId,
    add,
    remove = [],
  }: {
    emailAccountId: string;
    snippetId: string;
    add: SnippetAttachmentFile[];
    remove?: string[];
  },
): Promise<SnippetAttachmentSummary[]> {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Snippet"
    WHERE "id" = ${snippetId} AND "emailAccountId" = ${emailAccountId}
    FOR UPDATE
  `;
  if (!locked.length) throw new SafeError("Snippet not found", 404);

  const removeIds = [...new Set(remove)];
  if (removeIds.length) {
    const { count } = await tx.snippetAttachment.deleteMany({
      where: { id: { in: removeIds }, snippetId },
    });
    if (count !== removeIds.length)
      throw new SafeError("Snippet file not found");
  }
  if (!add.length) return [];

  const kept = await tx.snippetAttachment.findMany({
    where: { snippetId },
    select: { size: true },
  });
  checkSnippetAttachmentLimits({ kept, added: add });
  await checkAccountSnippetStorage(tx, { emailAccountId, add });

  const added: SnippetAttachmentSummary[] = [];
  for (const file of add) {
    added.push(
      await tx.snippetAttachment.create({
        data: {
          snippetId,
          filename: file.filename,
          mimeType: file.mimeType,
          size: file.content.byteLength,
          content: Buffer.from(file.content),
        },
        select: SUMMARY_SELECT,
      }),
    );
  }
  return added;
}

// Snippet files live in the shared database, so one mailbox's total is
// capped too. An advisory lock per account (released with the transaction)
// keeps uploads to two snippets at once from both slipping under it, without
// locking the account's row, which mail processing writes to.
async function checkAccountSnippetStorage(
  tx: SnippetTransaction,
  {
    emailAccountId,
    add,
  }: { emailAccountId: string; add: SnippetAttachmentFile[] },
) {
  await tx.$queryRaw`
    SELECT 1 FROM (
      SELECT pg_advisory_xact_lock(hashtextextended(${`snippet-attachments:${emailAccountId}`}, 0))
    ) AS "lock"
  `;
  const stored = await tx.snippetAttachment.aggregate({
    where: { snippet: { emailAccountId } },
    _sum: { size: true },
  });
  const total =
    (stored?._sum?.size ?? 0) +
    add.reduce((sum, file) => sum + file.content.byteLength, 0);
  if (total > SNIPPET_ATTACHMENT_LIMITS.maxAccountBytes)
    throw new SafeError(
      `Snippet files can add up to ${formatMegabytes(SNIPPET_ATTACHMENT_LIMITS.maxAccountBytes)} per account. Remove files from other snippets first.`,
    );
}

export async function removeSnippetAttachment({
  emailAccountId,
  snippetId,
  attachmentId,
}: {
  emailAccountId: string;
  snippetId: string;
  attachmentId: string;
}) {
  const { count } = await prisma.snippetAttachment.deleteMany({
    where: { id: attachmentId, snippetId, snippet: { emailAccountId } },
  });
  if (count === 0) throw new SafeError("Snippet file not found");
}

export async function getSnippetAttachmentContent({
  emailAccountId,
  snippetId,
  attachmentId,
}: {
  emailAccountId: string;
  snippetId: string;
  attachmentId: string;
}) {
  const attachment = await prisma.snippetAttachment.findFirst({
    where: { id: attachmentId, snippetId, snippet: { emailAccountId } },
    select: { ...SUMMARY_SELECT, content: true },
  });
  if (!attachment) throw new SafeError("Snippet file not found", 404);
  return attachment;
}

export function decodeBase64Attachment(contentBase64: string): Uint8Array {
  const normalized = contentBase64.replace(/\s+/gu, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(normalized))
    throw new SafeError("The file content is not valid base64.");
  return new Uint8Array(Buffer.from(normalized, "base64"));
}

function formatMegabytes(bytes: number) {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

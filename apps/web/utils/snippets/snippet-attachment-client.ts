import type { AddSnippetAttachmentResponse } from "@/app/api/user/snippets/[snippetId]/attachments/route";
import { fetchWithAccount } from "@/utils/fetch";
import type { SnippetAttachmentSummary } from "@/utils/snippets/snippet-attachment-limits";

// Browser side of a snippet's files: upload from the snippet form, remove,
// and read back as File objects the composer attaches like a picked file.

function attachmentsUrl(snippetId: string) {
  return `/api/user/snippets/${encodeURIComponent(snippetId)}/attachments`;
}

export async function uploadSnippetAttachment({
  emailAccountId,
  snippetId,
  file,
}: {
  emailAccountId: string;
  snippetId: string;
  file: File;
}): Promise<AddSnippetAttachmentResponse> {
  const params = new URLSearchParams({
    filename: file.name,
    mimeType: file.type || "application/octet-stream",
  });
  const response = await fetchWithAccount({
    url: `${attachmentsUrl(snippetId)}?${params}`,
    emailAccountId,
    init: {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    },
  });
  if (!response.ok)
    throw new Error(
      (await readErrorMessage(response)) ?? `Could not add ${file.name}.`,
    );
  return response.json();
}

export async function removeSnippetAttachmentFile({
  emailAccountId,
  snippetId,
  attachmentId,
}: {
  emailAccountId: string;
  snippetId: string;
  attachmentId: string;
}) {
  const response = await fetchWithAccount({
    url: `${attachmentsUrl(snippetId)}/${encodeURIComponent(attachmentId)}`,
    emailAccountId,
    init: { method: "DELETE" },
  });
  if (!response.ok)
    throw new Error(
      (await readErrorMessage(response)) ?? "Could not remove the file.",
    );
}

export async function fetchSnippetAttachmentFile({
  emailAccountId,
  snippetId,
  attachment,
}: {
  emailAccountId: string;
  snippetId: string;
  attachment: SnippetAttachmentSummary;
}): Promise<File> {
  const response = await fetchWithAccount({
    url: `${attachmentsUrl(snippetId)}/${encodeURIComponent(attachment.id)}`,
    emailAccountId,
  });
  if (!response.ok)
    throw new Error(
      (await readErrorMessage(response)) ??
        `Could not load ${attachment.filename}.`,
    );
  const blob = await response.blob();
  return new File([blob], attachment.filename, { type: attachment.mimeType });
}

/**
 * Loads a snippet's files and hands them to the composer. `pending` counts
 * loads still running from the moment the snippet is inserted until the
 * files are in the attachment list, so a send in between can be held back.
 */
export async function attachSnippetFiles({
  emailAccountId,
  snippetId,
  attachments,
  pending,
  attach,
}: {
  emailAccountId: string;
  snippetId: string;
  attachments: SnippetAttachmentSummary[];
  pending: { current: number };
  attach: (files: File[]) => void | Promise<void>;
}) {
  if (!attachments.length) return;
  pending.current += 1;
  let attaching: void | Promise<void>;
  try {
    const files = await Promise.all(
      attachments.map((attachment) =>
        fetchSnippetAttachmentFile({ emailAccountId, snippetId, attachment }),
      ),
    );
    // The attachment list takes the files before attach's first await, and
    // from then on the send waits for their upload like any other file.
    attaching = attach(files);
  } finally {
    pending.current -= 1;
  }
  await attaching;
}

async function readErrorMessage(response: Response) {
  const body = (await response.json().catch(() => null)) as {
    error?: unknown;
  } | null;
  return typeof body?.error === "string" ? body.error : undefined;
}

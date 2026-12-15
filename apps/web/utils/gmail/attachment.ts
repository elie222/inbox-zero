import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { decodeGmailAttachmentStream } from "./attachment-stream";
import type { Attachment } from "nodemailer/lib/mailer";
import type { gmail_v1 } from "@googleapis/gmail";
import { withGmailRetry } from "@/utils/gmail/retry";
import type { ParsedMessage } from "@/utils/types";
import type { DraftAttachment } from "@/utils/email/types";

const embeddedPartPrefix = "gmail-part:";
const maximumEmbeddedBytes = 25_000_000;

export async function getGmailAttachment(
  gmail: gmail_v1.Gmail,
  messageId: string,
  attachmentId: string,
) {
  if (attachmentId.startsWith(embeddedPartPrefix)) {
    return readEmbeddedGmailAttachment(gmail, messageId, attachmentId);
  }
  const attachment = await withGmailRetry(() =>
    gmail.users.messages.attachments.get({
      userId: "me",
      id: attachmentId,
      messageId,
    }),
  );
  const attachmentData = attachment.data;
  return attachmentData;
}

export async function getGmailAttachmentStream(
  gmail: gmail_v1.Gmail,
  messageId: string,
  attachmentId: string,
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array>> {
  if (attachmentId.startsWith(embeddedPartPrefix)) {
    const attachment = await readEmbeddedGmailAttachment(
      gmail,
      messageId,
      attachmentId,
      signal,
    );
    return new ReadableStream({
      start(controller) {
        signal?.throwIfAborted();
        controller.enqueue(Buffer.from(attachment.data, "base64url"));
        controller.close();
      },
    });
  }
  const response = await withGmailRetry(() => {
    signal?.throwIfAborted();
    return gmail.users.messages.attachments.get(
      { userId: "me", id: attachmentId, messageId },
      { responseType: "stream", signal },
    );
  });
  if (signal?.aborted) {
    response.data.destroy();
    signal.throwIfAborted();
  }
  return decodeGmailAttachmentStream(
    // Node's web stream type is a separate declaration from the DOM one.
    Readable.toWeb(response.data) as unknown as ReadableStream<Uint8Array>,
    signal,
  );
}

// Gmail keeps this part header across saves, which gives each attachment an
// id that survives Gmail replacing a draft's message.
const ATTACHMENT_ID_HEADER = "X-Attachment-Id";

export type GmailAttachmentPart = {
  attachment: DraftAttachment;
  /** Small parts carry their bytes in the payload already. */
  data?: string;
};

/** The files in a message, by the rules every Gmail rebuild follows. */
export function listGmailAttachmentParts(
  messageId: string,
  payload: gmail_v1.Schema$MessagePart | null | undefined,
): GmailAttachmentPart[] {
  const parts = collectAttachmentParts(payload);
  const usedIds = new Set(
    parts.flatMap((part) => {
      const id = partHeaders(part).get(ATTACHMENT_ID_HEADER.toLowerCase());
      return id ? [id] : [];
    }),
  );
  const seen = new Map<string, number>();
  return parts.map((part) => {
    const headers = partHeaders(part);
    const contentId = headers.get("content-id")?.trim().replace(/^<|>$/g, "");
    const disposition = partDisposition(part);
    const providerAttachmentId =
      part.body?.attachmentId ?? embeddedGmailAttachmentId(part.partId ?? "");
    const data = part.body?.attachmentId
      ? undefined
      : (part.body?.data ?? undefined);
    const filename = part.filename || "attachment";
    const mimeType = part.mimeType || "application/octet-stream";
    const size =
      part.body?.size ?? (data ? Buffer.byteLength(data, "base64url") : 0);
    return {
      attachment: {
        id:
          headers.get(ATTACHMENT_ID_HEADER.toLowerCase()) ??
          derivedAttachmentId(seen, usedIds, filename, mimeType, size),
        filename,
        mimeType,
        size,
        disposition:
          disposition === "inline" || (!disposition && contentId)
            ? "inline"
            : "attachment",
        ...(contentId ? { contentId } : {}),
        messageId,
        providerAttachmentId,
      },
      data,
    };
  });
}

/** Downloads the parts and prepares them to be written into a new message. */
export async function readGmailAttachmentParts(
  gmail: gmail_v1.Gmail,
  parts: GmailAttachmentPart[],
): Promise<Attachment[]> {
  const attachments: Attachment[] = [];
  for (const { attachment, data } of parts) {
    const content =
      data ??
      (
        await getGmailAttachment(
          gmail,
          attachment.messageId,
          attachment.providerAttachmentId,
        )
      ).data;
    if (content == null) throw new Error("Missing Gmail attachment data");
    attachments.push(
      toGmailMailAttachment(attachment, Buffer.from(content, "base64url")),
    );
  }
  return attachments;
}

export async function getGmailMessageAttachments(
  gmail: gmail_v1.Gmail,
  messageId: string,
  payload: gmail_v1.Schema$MessagePart | null | undefined,
) {
  return readGmailAttachmentParts(
    gmail,
    listGmailAttachmentParts(messageId, payload),
  );
}

export function toGmailMailAttachment(
  attachment: Pick<
    DraftAttachment,
    "id" | "filename" | "mimeType" | "disposition" | "contentId"
  >,
  content: Buffer,
): Attachment {
  const inline = attachment.disposition === "inline" && attachment.contentId;
  return {
    filename: attachment.filename,
    contentType: attachment.mimeType,
    content,
    // An attached email must keep a 7bit or 8bit encoding (RFC 2046), so the
    // builder picks it; every other file is base64.
    ...(attachment.mimeType.startsWith("message/")
      ? {}
      : { contentTransferEncoding: "base64" }),
    contentDisposition: inline ? "inline" : "attachment",
    ...(inline ? { cid: attachment.contentId } : {}),
    headers: { [ATTACHMENT_ID_HEADER]: attachment.id },
  };
}

export function getEmbeddedGmailAttachmentDescriptors(
  payload: gmail_v1.Schema$MessagePart | null | undefined,
): NonNullable<ParsedMessage["attachments"]> {
  if (!payload) return [];
  if (payload.parts?.length) {
    return payload.parts.flatMap(getEmbeddedGmailAttachmentDescriptors);
  }
  if (
    payload.partId == null ||
    payload.body?.data == null ||
    payload.body.attachmentId ||
    !payload.mimeType
  )
    return [];
  const headers = new Map(
    payload.headers?.map(({ name, value }) => [name?.toLowerCase(), value]),
  );
  const disposition = headers
    .get("content-disposition")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  const mimeType =
    payload.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const isBodyPart =
    (mimeType === "text/plain" || mimeType === "text/html") &&
    !payload.filename &&
    disposition !== "attachment";
  if (isBodyPart) return [];
  const cid = headers.get("content-id");
  const isNamedInline = disposition === "inline" && Boolean(payload.filename);
  if (!cid && disposition !== "attachment" && !isNamedInline) return [];
  const size = Buffer.byteLength(payload.body.data, "base64url");
  if (size > maximumEmbeddedBytes) return [];
  return [
    {
      attachmentId: embeddedGmailAttachmentId(payload.partId),
      filename: payload.filename ?? "",
      mimeType: payload.mimeType,
      size,
      headers: {
        "content-id": cid ?? "",
        "content-type": headers.get("content-type") ?? payload.mimeType,
        "content-disposition":
          headers.get("content-disposition") ?? (cid ? "inline" : ""),
        "content-description": headers.get("content-description") ?? "",
        "content-transfer-encoding":
          headers.get("content-transfer-encoding") ?? "",
      },
    },
  ];
}

/** Small parts carry their bytes inline and have no Gmail attachment id. */
export function embeddedGmailAttachmentId(partId: string) {
  return embeddedPartPrefix + encodeURIComponent(partId);
}

async function readEmbeddedGmailAttachment(
  gmail: gmail_v1.Gmail,
  messageId: string,
  attachmentId: string,
  signal?: AbortSignal,
) {
  let partId: string;
  try {
    partId = decodeURIComponent(attachmentId.slice(embeddedPartPrefix.length));
  } catch {
    throw Object.assign(new Error("Invalid Gmail MIME part reference"), {
      code: 404,
    });
  }
  const response = await withGmailRetry(() => {
    signal?.throwIfAborted();
    return gmail.users.messages.get(
      { userId: "me", id: messageId, format: "full" },
      { signal },
    );
  });
  signal?.throwIfAborted();
  const parts = response.data.payload ? [response.data.payload] : [];
  while (parts.length) {
    const part = parts.pop()!;
    if (
      part.partId === partId &&
      part.body?.data != null &&
      !part.body.attachmentId
    ) {
      const size = Buffer.byteLength(part.body.data, "base64url");
      if (size > maximumEmbeddedBytes)
        throw Object.assign(
          new Error("Embedded Gmail MIME part is too large"),
          { code: 413 },
        );
      return { data: part.body.data, size };
    }
    parts.push(...(part.parts ?? []));
  }
  throw Object.assign(new Error("Gmail MIME part no longer exists"), {
    code: 404,
  });
}

function collectAttachmentParts(
  payload: gmail_v1.Schema$MessagePart | null | undefined,
): gmail_v1.Schema$MessagePart[] {
  if (!payload) return [];
  // An attached email is one file, not a set of parts to unpack.
  if (payload.mimeType === "message/rfc822") return [payload];
  if (payload.parts?.length)
    return payload.parts.flatMap((part) => collectAttachmentParts(part));
  if (!payload.mimeType || payload.mimeType.startsWith("multipart/")) return [];
  const isBody =
    payload.mimeType === "text/plain" || payload.mimeType === "text/html";
  if (isBody && !payload.filename && partDisposition(payload) !== "attachment")
    return [];
  return [payload];
}

function partDisposition(part: gmail_v1.Schema$MessagePart) {
  return partHeaders(part)
    .get("content-disposition")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
}

function partHeaders(part: gmail_v1.Schema$MessagePart) {
  return new Map(
    (part.headers ?? []).map(({ name, value }) => [
      name?.toLowerCase(),
      value ?? undefined,
    ]),
  );
}

// A file without our id header (written by another client, or never rebuilt)
// gets an id from what Gmail reports about it, so listing it before and after
// a rebuild yields the same id that the rebuild then writes into the header.
// Ids other files already carry are skipped, so identical files never share one.
function derivedAttachmentId(
  seen: Map<string, number>,
  usedIds: Set<string>,
  filename: string,
  mimeType: string,
  size: number,
) {
  const key = JSON.stringify([filename, mimeType, size]);
  let occurrence = seen.get(key) ?? 0;
  let id: string;
  do {
    id = createHash("sha256")
      .update(`${key}:${occurrence}`)
      .digest("hex")
      .slice(0, 32);
    occurrence++;
  } while (usedIds.has(id));
  seen.set(key, occurrence);
  usedIds.add(id);
  return id;
}

import { NextResponse } from "next/server";
import { z } from "zod";
import { withEmailAccount } from "@/utils/middleware";
import {
  getSnippetAttachmentContent,
  removeSnippetAttachment,
} from "@/utils/snippets/snippet-attachments";

const paramsSchema = z.object({
  snippetId: z.string().min(1),
  attachmentId: z.string().min(1),
});

/** The file's bytes, read by the composer when it inserts the snippet. */
export const GET = withEmailAccount(
  "user/snippets/attachments/get",
  async (request, context) => {
    const params = paramsSchema.parse(await context.params);
    const attachment = await getSnippetAttachmentContent({
      emailAccountId: request.auth.emailAccountId,
      ...params,
    });
    return new NextResponse(new Uint8Array(attachment.content), {
      headers: {
        // Stored bytes are untrusted, so a browser must never render them.
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
);

export const DELETE = withEmailAccount(
  "user/snippets/attachments/remove",
  async (request, context) => {
    const params = paramsSchema.parse(await context.params);
    await removeSnippetAttachment({
      emailAccountId: request.auth.emailAccountId,
      ...params,
    });
    return NextResponse.json({ removed: true });
  },
);

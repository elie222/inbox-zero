import { NextResponse } from "next/server";
import { z } from "zod";
import { SafeError } from "@/utils/error";
import { withEmailAccount } from "@/utils/middleware";
import { readRequestBytes } from "@/utils/request-body";
import { addSnippetAttachment } from "@/utils/snippets/snippet-attachments";
import {
  SNIPPET_ATTACHMENT_LIMITS,
  type SnippetAttachmentSummary,
} from "@/utils/snippets/snippet-attachment-limits";

export type AddSnippetAttachmentResponse = SnippetAttachmentSummary;

const paramsSchema = z.object({ snippetId: z.string().min(1) });

/**
 * Stores a file on a snippet. The body is the raw file; its name and type
 * come as query parameters.
 */
export const POST = withEmailAccount(
  "user/snippets/attachments/add",
  async (request, context) => {
    const { snippetId } = paramsSchema.parse(await context.params);
    const params = request.nextUrl.searchParams;
    const content = await readRequestBytes(
      request,
      SNIPPET_ATTACHMENT_LIMITS.maxFileBytes,
    );
    if (!content)
      throw new SafeError(
        "This file is too large for a snippet, or the upload was incomplete.",
        413,
      );
    const attachment = await addSnippetAttachment({
      emailAccountId: request.auth.emailAccountId,
      snippetId,
      filename: params.get("filename") ?? "",
      mimeType: params.get("mimeType") ?? "",
      content,
    });
    return NextResponse.json(attachment satisfies AddSnippetAttachmentResponse);
  },
);

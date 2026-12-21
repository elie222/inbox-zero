import { DRAFT_ATTACHMENT_DIRECT_UPLOAD_LIMIT_BYTES } from "@/utils/email/draft-attachment-upload";

// Files a snippet carries are kept in the database with the snippet and
// copied onto the mailbox draft when the snippet is inserted. Each upload is
// one request, so a file stays under the server's request size limit.
export const SNIPPET_ATTACHMENT_LIMITS = {
  maxFiles: 5,
  maxFileBytes: DRAFT_ATTACHMENT_DIRECT_UPLOAD_LIMIT_BYTES - 1,
  maxTotalBytes: 10 * 1024 * 1024,
  /** All snippet files of one mailbox together, kept in the shared database. */
  maxAccountBytes: 100 * 1024 * 1024,
} as const;

export type SnippetAttachmentSummary = {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
};

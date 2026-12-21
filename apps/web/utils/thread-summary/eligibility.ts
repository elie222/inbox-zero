// Auto Summarize only pays for itself on conversations that take a while to
// read: three or more messages, or one long message. Shared by the reader,
// which skips the request for short threads, and the server, which decides
// from the provider's copy of the thread.

export const THREAD_SUMMARY_MIN_MESSAGES = 3;
export const THREAD_SUMMARY_LONG_BODY_CHARS = 1500;

export function isThreadSummaryEligible({
  messageCount,
  longestBodyLength,
}: {
  messageCount: number;
  longestBodyLength: number;
}) {
  if (messageCount === 0) return false;
  return (
    messageCount >= THREAD_SUMMARY_MIN_MESSAGES ||
    longestBodyLength >= THREAD_SUMMARY_LONG_BODY_CHARS
  );
}

/**
 * The reader's estimate of a message's readable length, measured the way the
 * server measures it before summarizing: the HTML part first, markup removed so
 * a short email in a heavy template does not count as long, and quoted history
 * left out so a short reply above a long quote does not either. Forwarded text
 * counts, as it does on the server.
 */
export function estimateBodyLength(message: {
  textPlain?: string | null;
  textHtml?: string | null;
  snippet?: string | null;
}) {
  if (message.textHtml)
    return collapse(withoutQuotedText(stripHtml(message.textHtml))).length;
  if (message.textPlain?.trim())
    return collapse(withoutQuotedText(message.textPlain)).length;
  return collapse(message.snippet ?? "").length;
}

function stripHtml(html: string) {
  return (
    html
      .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      // Quoted history sits in blockquotes, nested ones included, so the
      // span from the first opening tag to the last closing tag goes.
      .replace(/<blockquote[\s\S]*<\/blockquote>/gi, " ")
      .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
  );
}

// "On <date>, <name> wrote:" and Outlook's "-----Original Message-----" start
// the quoted history of a reply, and lines starting with ">" are quoted.
const QUOTE_HEADER =
  /^\s*(?:On\b[^\n]*\bwrote:|-{2,}\s*Original Message\s*-{2,})\s*$/im;

function withoutQuotedText(text: string) {
  const header = text.search(QUOTE_HEADER);
  const reply = header === -1 ? text : text.slice(0, header);
  return reply
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("\n");
}

function collapse(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

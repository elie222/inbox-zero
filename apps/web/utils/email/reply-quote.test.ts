import { describe, expect, it } from "vitest";
import { buildReplyQuote } from "./reply-quote";

describe("buildReplyQuote", () => {
  it("unwraps full html documents so nested html/head/body tags are not placed inside a blockquote", () => {
    const result = buildReplyQuote({
      textContent: "Thanks!",
      message: {
        headers: {
          from: "Sender <sender@example.com>",
          date: "2026-12-10T10:46:00.000Z",
        },
        textPlain: "Welcome to Inbox Zero",
        textHtml: `<!doctype html>
<html lang="und" style="background-color:transparent">
  <head>
    <title>Welcome</title>
    <style>body { margin: 0; }</style>
  </head>
  <body class="email-body" style="word-spacing:normal;background-color:transparent">
    <div>Welcome to Inbox Zero</div>
  </body>
</html>`,
      },
    });

    expect(result.quotedContentHtml).not.toMatch(
      /<(?:!doctype|\/?(?:html|head|body))\b/i,
    );
    expect(result.quotedContentHtml).not.toContain("<style>");
    expect(result.quotedContentHtml).toContain(
      "<div>Welcome to Inbox Zero</div>",
    );
  });
});

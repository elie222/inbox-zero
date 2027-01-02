import { describe, expect, it } from "vitest";
import { getEmailActionRecipient, htmlToText } from "./tools";

describe("htmlToText", () => {
  it("decodes HTML entities so email previews render real characters", () => {
    const html =
      "<p>Ol&aacute;, Bah,</p><p>Espero que esteja tudo bem com voc&ecirc;.</p><p>Abra&ccedil;os,<br>Bert</p>";

    expect(htmlToText(html)).toBe(
      "Olá, Bah,\n Espero que esteja tudo bem com você.\n Abraços,\nBert",
    );
  });

  it("collapses non-breaking spaces (decoded from &nbsp;) into regular spaces", () => {
    expect(htmlToText("<p>hello&nbsp;&nbsp;world</p>")).toBe("hello world");
  });

  it("decodes &amp; via he.decode rather than the previous manual replace", () => {
    expect(htmlToText("Tom &amp; Jerry")).toBe("Tom & Jerry");
  });
});

describe("getEmailActionRecipient", () => {
  it("shows the pending reply target instead of the original From before confirmation", () => {
    expect(
      getEmailActionRecipient({
        actionType: "reply_email",
        pendingOrOutputTo: "reply-to@example.com",
      }),
    ).toBe("reply-to@example.com");
  });

  it("shows the confirmed server target after confirmation", () => {
    expect(
      getEmailActionRecipient({
        actionType: "reply_email",
        confirmationResultTo: "reply-to@example.com",
        pendingOrOutputTo: undefined,
      }),
    ).toBe("reply-to@example.com");
  });

  it("prefers the confirmed target over a stale pending target", () => {
    expect(
      getEmailActionRecipient({
        actionType: "reply_email",
        confirmationResultTo: "confirmed@example.com",
        pendingOrOutputTo: "pending@example.com",
      }),
    ).toBe("confirmed@example.com");
  });

  it("uses the matching source message for a reply saved before the target was recorded", () => {
    const messages = [
      { id: "other", headers: { from: "other@example.com" } },
      {
        id: "source",
        headers: {
          from: "sender@example.com",
          "reply-to": " desk@example.com ",
        },
      },
    ];
    expect(
      getEmailActionRecipient({
        actionType: "reply_email",
        replyMessageId: "source",
        messages,
      }),
    ).toBe("desk@example.com");
    expect(
      getEmailActionRecipient({
        actionType: "reply_email",
        replyMessageId: "missing",
        messages,
      }),
    ).toBeUndefined();
    expect(
      getEmailActionRecipient({
        actionType: "send_email",
        replyMessageId: "source",
        messages,
      }),
    ).toBeUndefined();
  });

  it("uses From only after checking the original headers for Reply-To", () => {
    expect(
      getEmailActionRecipient({
        actionType: "reply_email",
        replyMessageId: "source",
        messages: [
          {
            id: "source",
            headers: { from: "sender@example.com", "reply-to": " " },
          },
        ],
      }),
    ).toBe("sender@example.com");
  });
});

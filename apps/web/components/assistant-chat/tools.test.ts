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
        referenceFrom: "sender@example.com",
      }),
    ).toBe("reply-to@example.com");
  });

  it("shows the confirmed server target after confirmation", () => {
    expect(
      getEmailActionRecipient({
        actionType: "reply_email",
        confirmationResultTo: "reply-to@example.com",
        pendingOrOutputTo: undefined,
        referenceFrom: "sender@example.com",
      }),
    ).toBe("reply-to@example.com");
  });

  it("prefers the confirmed target over a stale pending target", () => {
    expect(
      getEmailActionRecipient({
        actionType: "reply_email",
        confirmationResultTo: "confirmed@example.com",
        pendingOrOutputTo: "pending@example.com",
        referenceFrom: "sender@example.com",
      }),
    ).toBe("confirmed@example.com");
  });

  it("falls back to reference From only for legacy reply payloads without a target", () => {
    expect(
      getEmailActionRecipient({
        actionType: "reply_email",
        referenceFrom: "sender@example.com",
      }),
    ).toBe("sender@example.com");
    expect(
      getEmailActionRecipient({
        actionType: "send_email",
        referenceFrom: "sender@example.com",
      }),
    ).toBeUndefined();
  });
});

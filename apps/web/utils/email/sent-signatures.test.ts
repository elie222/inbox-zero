import { describe, expect, it, vi } from "vitest";
import { getMockMessage } from "@/__tests__/helpers";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import { findSentSignatures } from "./sent-signatures";

const english = '<div dir="ltr"><div>Best,</div><div>Ada Lovelace</div></div>';
const german =
  '<div dir="ltr"><div>Viele Grüße,</div><div>Ada Lovelace</div></div>';

describe("findSentSignatures", () => {
  it("finds each signature the user sends, most used first", async () => {
    const emailProvider = providerWithSent([
      gmailMessage("Hallo", german),
      gmailMessage("Hi", english),
      gmailMessage("Hey", english),
      outlookMessage("Moin", german),
      outlookMessage("Hi again", english),
    ]);

    const found = await findSentSignatures({
      emailProvider,
      knownSignatures: [],
    });

    expect(found).toEqual([
      { html: english, count: 3 },
      { html: german, count: 2 },
    ]);
  });

  it("ignores signatures in quoted replies and ones already saved", async () => {
    const emailProvider = providerWithSent([
      gmailMessage(
        `Sounds good<div class="gmail_quote"><blockquote>Thanks<div class="gmail_signature">Grace Hopper</div></blockquote></div>`,
        english,
      ),
      gmailMessage("Hallo", german),
    ]);

    const found = await findSentSignatures({
      emailProvider,
      knownSignatures: ["<p>Viele  Grüße,</p><p>Ada Lovelace</p>"],
    });

    expect(found).toEqual([{ html: english, count: 1 }]);
  });

  it("does not count a correspondent's signature repeated in Outlook replies", async () => {
    const history = `<div><div id="divRplyFwdMsg">From: Grace</div></div>
      <div>Original message<div class="gmail_signature">Grace Hopper</div></div>`;
    const emailProvider = providerWithSent([
      ...["Yes", "Thanks", "OK"].map((reply) =>
        getMockMessage({ textHtml: `<div>${reply}</div>${history}` }),
      ),
      getMockMessage({
        textHtml: `<div>Hi</div><div id="Signature">${english}</div>${history}`,
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([{ html: english, count: 1 }]);
  });

  it("stops at Outlook desktop reply headers without a provider id", async () => {
    const history = `<div style="border:none;border-top:solid #E1E1E1 1.0pt;padding:3.0pt 0cm 0cm 0cm">
      <p class="MsoNormal"><b>From:</b> Grace<br><b>Sent:</b> Earlier</p>
      </div><div id="Signature">Grace Hopper</div>`;
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml: `<div class="WordSection1"><p>Thanks</p>${history}</div>`,
      }),
      getMockMessage({
        textHtml: `<div class="WordSection1"><div style="border-top:solid #E1E1E1 1pt">Section</div>
          <div id="Signature">${english}</div>${history}</div>`,
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([{ html: english, count: 1 }]);
  });

  it.each([
    "",
    "padding:3pt 0cm 0cm 0cm",
  ])("stops before an Outlook reply with one formatted field (%s)", async (padding) => {
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml: `<div class="WordSection1"><p>Thanks</p>
            <div style="border-top:solid #E1E1E1 1pt;${padding}">
              <p class="MsoNormal"><b>From:</b> Grace<br>Earlier message</p>
            </div><div id="Signature">Grace Hopper</div></div>`,
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([]);
  });

  it.each([
    [
      "multiline sender",
      "<b>From</b><br>Grace &lt;grace@example.com&gt;<br>Sent: Yesterday",
    ],
    ["wrapped attribution", "<b>On Monday, Grace<br>wrote:</b>"],
    ["leading break", "<br><b>From:</b> Grace"],
    ["unicode line separator", "<b>From\u2028:</b> Grace<br>Earlier"],
    ["single field", "<b>From:</b> Grace<br>Earlier"],
    ["bold value", "<b>From: Grace</b><br>Earlier"],
    ["bold line break", "<b>From: Grace<br>Sent: Yesterday</b>"],
    ["separate punctuation", "<b>From</b>: Grace<br>Earlier"],
    [
      "spacer paragraph",
      "<b>From:</b> Grace<br><b>Sent:</b> Earlier",
      '<p class="MsoNormal"><o:p>&nbsp;</o:p></p>',
    ],
  ])("recognizes an Outlook reply with %s inside and outside the signature", async (_name, fields, spacer = "") => {
    const history = `<div style="border-top:solid #E1E1E1 1pt;padding:3pt 0cm 0cm 0cm">
      ${spacer}<p class="MsoNormal">${fields}</p></div>Earlier reply<div id="Signature">Grace</div>`;
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml: `<div class="WordSection1">Thanks${history}</div>`,
      }),
      getMockMessage({
        textHtml: `<div class="WordSection1"><div id="Signature">Ada${history}</div></div>`,
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([{ html: "Ada", count: 1 }]);
  });

  it("preserves blockquote formatting inside the sender's signature", async () => {
    const signature = "<blockquote>Ada Lovelace</blockquote>";
    const emailProvider = providerWithSent([
      gmailMessage("Hi", signature),
      getMockMessage({
        textHtml:
          '<blockquote><div id="Signature">Grace Hopper</div></blockquote>',
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([{ html: signature, count: 1 }]);
  });

  it("does not resume searching for signatures after a quoted reply", async () => {
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml:
          '<p>Thanks</p><blockquote>Previous message</blockquote><div id="Signature">Grace Hopper</div>',
      }),
      getMockMessage({
        textHtml:
          '<blockquote id="Signature">Grace Hopper</blockquote><div class="gmail_signature">Earlier sender</div>',
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([]);
  });

  it("excludes blockquotes carrying their own signature markers", async () => {
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml: '<blockquote id="Signature">Grace Hopper</blockquote>',
      }),
      gmailMessage(
        "Hi",
        `${english}<blockquote>Earlier reply<div id="Signature">Grace Hopper</div></blockquote>`,
      ),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([{ html: english, count: 1 }]);
  });

  it("trims a desktop reply inside a signature when WordSection1 wraps both", async () => {
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml: `<div class="WordSection1"><div id="Signature">Ada
          <div style="border-top:solid #E1E1E1 1pt;padding:3pt 0cm 0cm 0cm">
            <p class="MsoNormal"><b>From:</b> Grace<br><b>Sent:</b> Earlier</p>
          </div>Earlier message</div></div>`,
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([{ html: "Ada", count: 1 }]);
  });

  it.each([
    "",
    "padding:4px",
  ])("preserves a bordered Outlook signature with a bold name (%s)", async (padding) => {
    const html = '<p class="MsoNormal"><b>Ada</b><br>Engineer</p>';
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml: `<div class="WordSection1"><div id="Signature" style="border-top:1px solid black;${padding}">${html}</div></div>`,
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([{ html, count: 1 }]);
  });

  it.each([
    ["Engineer", "1px solid #ccc"],
    ["Phone: 555", "1px solid #ccc"],
    ["Phone: 555", "solid #E1E1E1 1pt"],
  ])("keeps a bordered block inside an Outlook signature (%s, %s)", async (detail, border) => {
    const html = `<div style="border-top:${border}"><p class="MsoNormal"><b>Ada</b><br>${detail}</p></div>`;
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml: `<div class="WordSection1"><div id="Signature">${html}</div></div>`,
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([{ html, count: 1 }]);
  });

  it("does not mistake later signature paragraphs for a reply header", async () => {
    const html =
      '<p class="MsoNormal">Ada</p><p class="MsoNormal"><b>Office:</b> London<br><b>Team:</b> Research</p>';
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml: `<div class="WordSection1"><div id="Signature" style="border-top:1px solid black;padding:4px">${html}</div></div>`,
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([{ html, count: 1 }]);
  });

  it.each([
    "Point one",
    "Cost: 5 dollars",
  ])("keeps the signature after a bordered Outlook summary (%s)", async (detail) => {
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml: `<div class="WordSection1"><div style="border-top:1px solid #000">
          <p class="MsoNormal"><b>Summary</b><br>${detail}</p>
          </div><div id="Signature">Ada</div></div>`,
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([{ html: "Ada", count: 1 }]);
  });

  it("recognizes equivalent uppercase and longhand Outlook border declarations", async () => {
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml: `<div class="WordSection1">Thanks
          <div style="BORDER-TOP:solid #E1E1E1 1pt">
            <p class="MsoNormal"><b>From</b><br>Grace &lt;grace@example.com&gt;<br>Sent: Yesterday</p>
          </div><div id="Signature">Grace</div></div>`,
      }),
      getMockMessage({
        textHtml: `<div class="WordSection1">Thanks
          <div style="border-top-style:solid;border-top-color:#E1E1E1;border-top-width:1pt">
            <p class="MsoNormal"><b>From</b><br>Grace &lt;grace@example.com&gt;<br>Sent: Yesterday</p>
          </div><div id="Signature">Grace</div></div>`,
      }),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([]);
  });

  it("keeps the signature before reply headers inside the same wrapper", async () => {
    const history =
      '<div class="moz-cite-prefix">Earlier reply</div>Earlier text<div id="Signature">Grace</div>';
    const emailProvider = providerWithSent([
      gmailMessage("Hi", `Ada<blockquote>${history}</blockquote>`),
      gmailMessage(
        "Hi",
        `Ada<blockquote>${history}</blockquote><div>Quoted line</div>`,
      ),
      gmailMessage("Hi", `Ada${history}`),
    ]);

    expect(
      await findSentSignatures({ emailProvider, knownSignatures: [] }),
    ).toEqual([{ html: "Ada", count: 3 }]);
  });

  it("keeps the Inbox Zero footer and blank spacer out of a signature", async () => {
    const emailProvider = providerWithSent([
      getMockMessage({
        textHtml: `<p>Hi</p><div data-smartmail="gmail_signature"><div><br></div><div>Ada</div><br><div>Sent with <a href="https://www.getinboxzero.com">Inbox Zero</a></div></div>`,
      }),
    ]);

    const found = await findSentSignatures({
      emailProvider,
      knownSignatures: [],
    });

    expect(found).toEqual([{ html: "<div>Ada</div>", count: 1 }]);
  });
});

function providerWithSent(messages: ReturnType<typeof getMockMessage>[]) {
  return createMockEmailProvider({
    getSentMessages: vi.fn().mockResolvedValue(messages),
  });
}

function gmailMessage(body: string, signature: string) {
  return getMockMessage({
    textHtml: `<div dir="ltr">${body}<br clear="all"><div><br></div><span class="gmail_signature_prefix">-- </span><br><div dir="ltr" class="gmail_signature" data-smartmail="gmail_signature">${signature}</div></div>`,
  });
}

function outlookMessage(body: string, signature: string) {
  return getMockMessage({
    textHtml: `<html><body><div>${body}</div><div id="Signature">${signature}</div></body></html>`,
  });
}

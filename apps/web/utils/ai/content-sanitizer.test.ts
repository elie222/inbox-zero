import { describe, expect, test } from "vitest";
import { emailToContentForAI } from "./content-sanitizer";

function content(textHtml: string) {
  return emailToContentForAI(
    { textPlain: "", textHtml, snippet: "" },
    { maxLength: 0 },
  );
}

describe("newsletter column visibility", () => {
  test("keeps readable columns without restoring hidden siblings", () => {
    const result = content(`
      <table><tr><td style="font-size:0">
        hidden intro
        <div style="display:inline-block;font-size:16px">
          Meeting moved to Friday<span style="font-size:0">hidden again</span>
        </div>
        <div><span style="font-size:1rem">Agenda</span></div>
        hidden footer
      </td></tr></table><p>Contact us</p>
    `);
    expect(result).toContain("Meeting moved to Friday");
    expect(result).toContain("Agenda");
    expect(result).toContain("Contact us");
    expect(result).not.toContain("hidden");
  });

  test.each([
    "font-size:1em",
    "font-size:1px",
    "font-size:0.01pt",
    "font-size:16px;font-size:+0px",
    "font-size:16px;font-size:0e0px",
    "background:url('x;font-size:16px;y')",
    "font-size:var(--unknown)",
    "font-size:120%",
    "font-size:inherit",
    "font-size:0 !important;font-size:16px",
    "font-size:12px;font-size:0",
  ])("respects %s inside a zero-sized wrapper", (style) => {
    const result = content(
      `<div style="font-size:0"><span style="${style}">hidden</span></div><p>Visible</p>`,
    );
    expect(result).toContain("Visible");
    expect(result).not.toContain("hidden");
  });

  test("resolves rem against the document root", () => {
    const result = content(
      '<html style="font-size:0"><body><div style="font-size:1rem">hidden</div><p style="font-size:16px">Visible</p></body></html>',
    );
    expect(result).not.toContain("hidden");
    expect(result).toContain("Visible");
  });

  test("does not emit hidden links or image descriptions", () => {
    const result = emailToContentForAI(
      {
        textPlain: "",
        snippet: "",
        textHtml:
          '<div style="font-size:0"><a href="https://hidden.example">hidden</a><img alt="hidden description"><span style="font-size:16px"><a href="https://visible.example">Visible</a></span></div>',
      },
      { maxLength: 0, includeLinkUrls: true, includeImageAltText: true },
    );
    expect(result).not.toContain("hidden");
    expect(result).toContain("visible.example");
  });

  test.each(["medium", "initial", "calc(16px)", "12pt"])(
    "restores readable text with %s",
    (size) => {
      const result = content(
        `<div style="font-size:0"><span style="font-size:${size}">Visible</span></div>`,
      );
      expect(result).toContain("Visible");
    },
  );

  test.each(["display:none", "visibility:hidden"])(
    "a positive size cannot override %s",
    (style) => {
      const result = content(
        `<div style="${style}"><span style="font-size:16px">hidden</span></div><p>Visible</p>`,
      );
      expect(result).not.toContain("hidden");
    },
  );
});

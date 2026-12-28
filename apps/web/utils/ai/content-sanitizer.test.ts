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

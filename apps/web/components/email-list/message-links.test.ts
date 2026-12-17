// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { getLinkDisplayText, getMessageLinks } from "./message-links";

describe("getMessageLinks", () => {
  it("lists a message's links once each, in reading order, with their text", () => {
    const links = getMessageLinks({
      textHtml: `
        <p>See the <a href="https://example.com/report">quarterly report</a>.</p>
        <p>Raw link: https://docs.example.org/guide</p>
        <p><a href="https://example.com/report">quarterly report again</a></p>
        <p><a href="mailto:team@example.com">team@example.com</a></p>`,
    });

    expect(links).toEqual([
      { url: "https://example.com/report", label: "quarterly report" },
      {
        url: "https://docs.example.org/guide",
        label: "docs.example.org/guide",
      },
      { url: "mailto:team@example.com", label: "team@example.com" },
    ]);
  });

  it("leaves out addresses the message view would never open", () => {
    const links = getMessageLinks({
      textHtml: `
        <a href="javascript:alert(1)">run</a>
        <a href="data:text/html,hi">data</a>
        <a href="cid:image001">inline</a>
        <a href="#top">top</a>
        <code>https://example.com/in-code</code>`,
    });

    expect(links).toEqual([]);
  });

  it("names an image link by its alt text, or by its address", () => {
    const links = getMessageLinks({
      textHtml: `
        <a href="https://example.com/a"><img alt="Download the app" src="x.png"></a>
        <a href="https://example.com/b/"><img src="y.png"></a>`,
    });

    expect(links).toEqual([
      { url: "https://example.com/a", label: "Download the app" },
      { url: "https://example.com/b/", label: "example.com/b" },
    ]);
  });

  it("finds links in a plain text message", () => {
    expect(
      getMessageLinks({ textPlain: "Agenda at https://example.com/agenda ok" }),
    ).toEqual([
      {
        url: "https://example.com/agenda",
        label: "example.com/agenda",
      },
    ]);
  });
});

describe("getLinkDisplayText", () => {
  it("shows an address without its scheme", () => {
    expect(getLinkDisplayText("https://example.com/path/")).toBe(
      "example.com/path",
    );
    expect(getLinkDisplayText("mailto:a%40b@example.com?subject=Hi")).toBe(
      "a@b@example.com",
    );
  });
});

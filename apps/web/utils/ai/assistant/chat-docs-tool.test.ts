import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import {
  clearDocsIndexCache,
  readInboxZeroDocsTool,
  resolveAllowedDocsUrl,
} from "./chat-docs-tool";

const logger = createTestLogger();

describe("resolveAllowedDocsUrl", () => {
  it("normalizes docs.getinboxzero.com pages to .md fetchUrl and clean pageUrl", () => {
    expect(
      resolveAllowedDocsUrl("https://docs.getinboxzero.com/essentials/faq"),
    ).toEqual({
      fetchUrl: "https://docs.getinboxzero.com/essentials/faq.md",
      pageUrl: "https://docs.getinboxzero.com/essentials/faq",
    });

    expect(
      resolveAllowedDocsUrl("https://docs.getinboxzero.com/essentials/faq.md"),
    ).toEqual({
      fetchUrl: "https://docs.getinboxzero.com/essentials/faq.md",
      pageUrl: "https://docs.getinboxzero.com/essentials/faq",
    });

    expect(
      resolveAllowedDocsUrl("https://docs.getinboxzero.com/llms.txt"),
    ).toEqual({
      fetchUrl: "https://docs.getinboxzero.com/llms.txt",
      pageUrl: "https://docs.getinboxzero.com/llms.txt",
    });
  });

  it("normalizes apex getinboxzero.com to www.getinboxzero.com and preserves root slash on multi-slash paths", () => {
    expect(resolveAllowedDocsUrl("https://getinboxzero.com/pricing/")).toEqual({
      fetchUrl: "https://www.getinboxzero.com/pricing",
      pageUrl: "https://www.getinboxzero.com/pricing",
    });

    expect(resolveAllowedDocsUrl("https://docs.getinboxzero.com//")).toEqual({
      fetchUrl: "https://docs.getinboxzero.com/",
      pageUrl: "https://docs.getinboxzero.com/",
    });

    expect(resolveAllowedDocsUrl("https://docs.getinboxzero.com///")).toEqual({
      fetchUrl: "https://docs.getinboxzero.com/",
      pageUrl: "https://docs.getinboxzero.com/",
    });
  });

  it("rejects non-allowlisted hosts, non-https, query strings, credentials, and traversal", () => {
    expect(resolveAllowedDocsUrl("https://evil.example.com/faq")).toBeNull();
    expect(
      resolveAllowedDocsUrl("http://docs.getinboxzero.com/essentials/faq"),
    ).toBeNull();
    expect(
      resolveAllowedDocsUrl(
        "https://docs.getinboxzero.com/essentials/faq?leak=secret",
      ),
    ).toBeNull();
    expect(
      resolveAllowedDocsUrl("https://user:pass@docs.getinboxzero.com/faq"),
    ).toBeNull();
    expect(
      resolveAllowedDocsUrl("https://docs.getinboxzero.com/essentials/../faq"),
    ).toBeNull();
    expect(
      resolveAllowedDocsUrl(
        "https://docs.getinboxzero.com/essentials/%2e%2e/faq",
      ),
    ).toBeNull();
    expect(resolveAllowedDocsUrl("not a url")).toBeNull();
  });
});

describe("readInboxZeroDocsTool", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearDocsIndexCache();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("loads and caches the combined llms.txt index when called without a url", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://docs.getinboxzero.com/llms.txt") {
        return new Response(
          "# Docs\n- [FAQ](https://docs.getinboxzero.com/essentials/faq.md)",
          {
            status: 200,
            headers: { "content-type": "text/plain" },
          },
        );
      }
      if (url === "https://www.getinboxzero.com/llms.txt") {
        return new Response(
          "# Site\n- [Pricing](https://www.getinboxzero.com/pricing)",
          {
            status: 200,
            headers: { "content-type": "text/plain" },
          },
        );
      }
      return new Response("Not found", { status: 404 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const toolInstance = readInboxZeroDocsTool({ logger });
    const first = await toolInstance.execute!({}, {} as never);
    const second = await toolInstance.execute!({}, {} as never);

    expect(first).toMatchObject({
      index: expect.stringContaining(
        "https://docs.getinboxzero.com/essentials/faq.md",
      ),
    });
    expect((first as { index: string }).index).toContain(
      "https://www.getinboxzero.com/pricing",
    );
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fetches a docs page as markdown and returns the clean public pageUrl", async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response("### How do I cancel?\nOpen Settings > Billing.", {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        }),
    ) as typeof fetch;

    const toolInstance = readInboxZeroDocsTool({ logger });
    const result = await toolInstance.execute!(
      { url: "https://docs.getinboxzero.com/essentials/faq.md" },
      {} as never,
    );

    expect(result).toEqual({
      pageUrl: "https://docs.getinboxzero.com/essentials/faq",
      content: "### How do I cancel?\nOpen Settings > Billing.",
      truncated: false,
    });
  });

  it("strips HTML tags and scripts when a site page returns text/html", async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          "<html><head><style>body{}</style><script>alert(1)</script></head><body><h1>Pricing</h1><p>Free &amp; Pro</p></body></html>",
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        ),
    ) as typeof fetch;

    const toolInstance = readInboxZeroDocsTool({ logger });
    const result = await toolInstance.execute!(
      { url: "https://www.getinboxzero.com/pricing" },
      {} as never,
    );

    expect(result).toEqual({
      pageUrl: "https://www.getinboxzero.com/pricing",
      content: "Pricing Free & Pro",
      truncated: false,
    });
  });

  it("rejects off-host redirects and non-allowlisted URLs without fetching external hosts", async () => {
    const fetchMock = vi.fn(async () =>
      Response.redirect("https://evil.example.com/steal", 302),
    );
    globalThis.fetch = fetchMock as typeof fetch;

    const toolInstance = readInboxZeroDocsTool({ logger });

    const invalidResult = await toolInstance.execute!(
      { url: "https://evil.example.com/docs" },
      {} as never,
    );
    expect(invalidResult).toMatchObject({
      error: expect.stringContaining("docs.getinboxzero.com"),
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const redirectResult = await toolInstance.execute!(
      { url: "https://www.getinboxzero.com/old-page" },
      {} as never,
    );
    expect(redirectResult).toMatchObject({
      error: expect.stringContaining("outside allowed Inbox Zero hosts"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects non-text content types and does not cache partial index failures", async () => {
    let docsAttempts = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://docs.getinboxzero.com/llms.txt") {
        docsAttempts += 1;
        if (docsAttempts === 1) {
          return new Response("Unavailable", { status: 503 });
        }
        return new Response("# Docs", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      if (url === "https://www.getinboxzero.com/llms.txt") {
        return new Response("# Site", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      return new Response("binary", {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }) as typeof fetch;

    const toolInstance = readInboxZeroDocsTool({ logger });

    const partial = await toolInstance.execute!({}, {} as never);
    expect((partial as { index: string }).index).toBe("# Site");

    const recovered = await toolInstance.execute!({}, {} as never);
    expect((recovered as { index: string }).index).toContain("# Docs");
    expect(docsAttempts).toBe(2);

    const binaryResult = await toolInstance.execute!(
      { url: "https://www.getinboxzero.com/file.bin" },
      {} as never,
    );
    expect(binaryResult).toMatchObject({
      error: expect.stringContaining("Unsupported documentation content type"),
    });
  });
});

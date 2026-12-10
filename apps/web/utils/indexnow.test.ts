import { describe, expect, it, vi } from "vitest";
import {
  getSitemapUrlsModifiedSince,
  INDEXNOW_ENDPOINT,
  submitUrlsToIndexNow,
} from "@/utils/indexnow";

const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.com/</loc></url>
  <url>
    <loc>https://example.com/blog/post/new?a=1&amp;b=2</loc>
    <lastmod>2026-12-10T10:00:00.000Z</lastmod>
  </url>
  <url>
    <loc>https://example.com/blog/post/old</loc>
    <lastmod>2026-11-01T10:00:00.000Z</lastmod>
  </url>
  <url>
    <loc>https://example.com/blog/post/bad-date</loc>
    <lastmod>not-a-date</lastmod>
  </url>
</urlset>`;

describe("getSitemapUrlsModifiedSince", () => {
  it("returns only URLs whose lastmod is on or after the cutoff", () => {
    expect(
      getSitemapUrlsModifiedSince(sitemap, new Date("2026-12-09T00:00:00Z")),
    ).toEqual(["https://example.com/blog/post/new?a=1&b=2"]);
  });

  it("decodes numeric character references in URLs", () => {
    const xml = `<urlset>
      <url><loc>https://example.com/a?x=1&#38;y=2&#x26;z=3</loc><lastmod>2026-12-10T00:00:00Z</lastmod></url>
      <url><loc>https://example.com/b?q=&amp;#38;</loc><lastmod>2026-12-10T00:00:00Z</lastmod></url>
      <url><loc>https://example.com/c?q=&#38;lt;</loc><lastmod>2026-12-10T00:00:00Z</lastmod></url>
    </urlset>`;

    expect(
      getSitemapUrlsModifiedSince(xml, new Date("2026-12-09T00:00:00Z")),
    ).toEqual([
      "https://example.com/a?x=1&y=2&z=3",
      "https://example.com/b?q=&#38;",
      "https://example.com/c?q=&lt;",
    ]);
  });

  it("drops URLs that decode to whitespace, surrogates or other schemes", () => {
    const xml = `<urlset>
      <url><loc>https://example.com/a&#10;b</loc><lastmod>2026-12-10T00:00:00Z</lastmod></url>
      <url><loc>https://example.com/&#xD800;</loc><lastmod>2026-12-10T00:00:00Z</lastmod></url>
      <url><loc>javascript:alert(1)</loc><lastmod>2026-12-10T00:00:00Z</lastmod></url>
      <url><loc>/relative</loc><lastmod>2026-12-10T00:00:00Z</lastmod></url>
      <url><loc>https://example.com/c1&#133;</loc><lastmod>2026-12-10T00:00:00Z</lastmod></url>
      <url><loc>https://example.com/ok</loc><lastmod>2026-12-10T00:00:00Z</lastmod></url>
    </urlset>`;

    expect(
      getSitemapUrlsModifiedSince(xml, new Date("2026-12-09T00:00:00Z")),
    ).toEqual(["https://example.com/ok"]);
  });

  it("submits the normalized form of each URL", () => {
    const xml = `<urlset>
      <url><loc>https:example.com/x</loc><lastmod>2026-12-10T00:00:00Z</lastmod></url>
      <url><loc>https://example.com/a&quot;b</loc><lastmod>2026-12-10T00:00:00Z</lastmod></url>
    </urlset>`;

    expect(
      getSitemapUrlsModifiedSince(xml, new Date("2026-12-09T00:00:00Z")),
    ).toEqual(["https://example.com/x", "https://example.com/a%22b"]);
  });

  it("includes a URL modified exactly at the cutoff", () => {
    expect(
      getSitemapUrlsModifiedSince(sitemap, new Date("2026-11-01T10:00:00Z")),
    ).toContain("https://example.com/blog/post/old");
  });
});

describe("submitUrlsToIndexNow", () => {
  it("posts same-host URLs with the key location", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 202 }));

    const result = await submitUrlsToIndexNow({
      baseUrl: "https://example.com",
      key: "test-key-1234",
      urls: ["https://example.com/a", "https://other.com/b"],
      fetchImpl,
    });

    expect(result).toEqual({ submitted: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [endpoint, init] = fetchImpl.mock.calls[0];
    expect(endpoint).toBe(INDEXNOW_ENDPOINT);
    expect(JSON.parse(init.body)).toEqual({
      host: "example.com",
      key: "test-key-1234",
      keyLocation: "https://example.com/indexnow-key.txt",
      urlList: ["https://example.com/a"],
    });
  });

  it("skips malformed URLs instead of failing the run", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));

    const result = await submitUrlsToIndexNow({
      baseUrl: "https://example.com",
      key: "test-key-1234",
      urls: ["/relative", "https://example.com/a"],
      fetchImpl,
    });

    expect(result).toEqual({ submitted: 1 });
  });

  it("splits more than 10,000 URLs into batches", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const urls = Array.from(
      { length: 10_001 },
      (_, i) => `https://example.com/p/${i}`,
    );

    await submitUrlsToIndexNow({
      baseUrl: "https://example.com",
      key: "test-key-1234",
      urls,
      fetchImpl,
    });

    const batchSizes = fetchImpl.mock.calls.map(
      ([, init]) => JSON.parse(init.body).urlList.length,
    );
    expect(batchSizes).toEqual([10_000, 1]);
  });

  it("does not call IndexNow when there is nothing to submit", async () => {
    const fetchImpl = vi.fn();

    await submitUrlsToIndexNow({
      baseUrl: "https://example.com",
      key: "test-key-1234",
      urls: [],
      fetchImpl,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("throws when IndexNow rejects the submission", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 403 }));

    await expect(
      submitUrlsToIndexNow({
        baseUrl: "https://example.com",
        key: "test-key-1234",
        urls: ["https://example.com/a"],
        fetchImpl,
      }),
    ).rejects.toThrow("403");
  });
});

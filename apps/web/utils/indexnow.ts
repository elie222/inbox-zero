export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
export const INDEXNOW_KEY_PATH = "/indexnow-key.txt";

export const REQUEST_TIMEOUT_MS = 15_000;

// IndexNow accepts up to 10,000 URLs per request.
const MAX_URLS_PER_REQUEST = 10_000;

export function getSitemapUrlsModifiedSince(
  sitemapXml: string,
  since: Date,
): string[] {
  const urls: string[] = [];

  for (const [, entry] of sitemapXml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const loc = entry.match(/<loc>\s*([^<\s]+)\s*<\/loc>/)?.[1];
    const lastmod = entry.match(/<lastmod>\s*([^<\s]+)\s*<\/lastmod>/)?.[1];
    if (!loc || !lastmod) continue;

    const modifiedAt = new Date(lastmod);
    if (Number.isNaN(modifiedAt.getTime()) || modifiedAt < since) continue;

    urls.push(decodeXmlEntities(loc));
  }

  return [...new Set(urls)];
}

export async function submitUrlsToIndexNow({
  baseUrl,
  key,
  urls,
  fetchImpl = fetch,
}: {
  baseUrl: string;
  key: string;
  urls: string[];
  fetchImpl?: typeof fetch;
}): Promise<{ submitted: number }> {
  const origin = new URL(baseUrl).origin;
  const host = new URL(origin).host;
  const sameHostUrls = urls.filter((url) => getHost(url) === host);

  for (let i = 0; i < sameHostUrls.length; i += MAX_URLS_PER_REQUEST) {
    const response = await fetchImpl(INDEXNOW_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        host,
        key,
        keyLocation: `${origin}${INDEXNOW_KEY_PATH}`,
        urlList: sameHostUrls.slice(i, i + MAX_URLS_PER_REQUEST),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    // 200 and 202 both mean the submission was accepted.
    if (!response.ok) {
      throw new Error(
        `IndexNow submission failed with status ${response.status}`,
      );
    }
  }

  return { submitted: sameHostUrls.length };
}

function getHost(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function decodeXmlEntities(value: string): string {
  // &amp; is decoded last so "&amp;#38;" stays the literal text "&#38;".
  return value
    .replace(/&#(\d+);/g, (match, code) => fromCodePoint(Number(code), match))
    .replace(/&#x([0-9a-f]+);/gi, (match, code) =>
      fromCodePoint(Number.parseInt(code, 16), match),
    )
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

function fromCodePoint(codePoint: number, fallback: string): string {
  try {
    return String.fromCodePoint(codePoint);
  } catch {
    return fallback;
  }
}

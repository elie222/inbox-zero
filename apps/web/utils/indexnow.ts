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

    const url = normalizeAbsoluteHttpUrl(decodeXmlEntities(loc));
    if (url) urls.push(url);
  }

  return [...new Set(urls)];
}

// Decoded references can introduce whitespace, control characters or lone
// surrogates. Reject those, then submit the parser's normalized form so the
// payload never carries the raw decoded text.
function normalizeAbsoluteHttpUrl(url: string): string | null {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(url)) return null;

  try {
    encodeURI(url); // Throws on lone surrogates.
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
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

const NAMED_XML_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  quot: '"',
};

// One pass, so decoded text is never decoded again ("&#38;lt;" stays "&lt;").
function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|(amp|apos|gt|lt|quot));/gi,
    (match, decimal?: string, hex?: string, name?: string) => {
      if (name) return NAMED_XML_ENTITIES[name.toLowerCase()] ?? match;

      const codePoint = decimal
        ? Number(decimal)
        : Number.parseInt(hex ?? "", 16);
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return match;
      }
    },
  );
}

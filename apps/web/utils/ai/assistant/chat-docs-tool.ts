import { type InferUITool, tool } from "ai";
import { convert as convertHtmlToText } from "html-to-text";
import { z } from "zod";
import type { Logger } from "@/utils/logger";

const ALLOWED_DOCS_HOSTS = new Set([
  "docs.getinboxzero.com",
  "www.getinboxzero.com",
  "getinboxzero.com",
]);

const DOCS_INDEX_URLS = [
  "https://docs.getinboxzero.com/llms.txt",
  "https://www.getinboxzero.com/llms.txt",
] as const;

const DOCS_FETCH_TIMEOUT_MS = 8000;
const MAX_DOCS_CONTENT_CHARS = 20_000;
const MAX_REDIRECTS = 2;
const INDEX_CACHE_TTL_MS = 15 * 60 * 1000;

let cachedIndex: { content: string; expiresAt: number } | null = null;

const readInboxZeroDocsInputSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Exact https:// URL on docs.getinboxzero.com or www.getinboxzero.com from the docs index. Omit to list all available pages first.",
    ),
});

export const readInboxZeroDocsTool = ({ logger }: { logger: Logger }) =>
  tool({
    description:
      "Read official Inbox Zero documentation and site pages to answer questions about using or managing Inbox Zero (billing/cancellation, deleting account or data, keyboard shortcuts, settings, pricing, features, troubleshooting, or self-hosting). Call with no url first to get the index of available pages, then call again with the matching url. Answer briefly in your own words, link the public page URL, and never invent menus, buttons, or steps not in the page. Do not use this for questions about the user's emails or external services.",
    inputSchema: readInboxZeroDocsInputSchema,
    execute: async ({ url }) => {
      try {
        if (!url) {
          const index = await loadDocsIndex(logger);
          if (!index) {
            return {
              error:
                "Could not load the Inbox Zero documentation index right now. Users can browse https://docs.getinboxzero.com or contact support@getinboxzero.com.",
            };
          }
          return {
            index,
            note: "Call readInboxZeroDocs again with an exact url from this index to read that page.",
          };
        }

        const resolved = resolveAllowedDocsUrl(url);
        if (!resolved) {
          return {
            error:
              "Only https:// URLs on docs.getinboxzero.com or www.getinboxzero.com without query parameters are supported. Call readInboxZeroDocs with no url to see valid pages.",
          };
        }

        const result = await fetchAllowedDocsPage(resolved.fetchUrl);
        if (!result.ok) {
          logger.warn("Failed to fetch Inbox Zero docs page", {
            pageUrl: resolved.pageUrl,
            reason: result.error,
          });
          return {
            pageUrl: resolved.pageUrl,
            error: result.error,
          };
        }

        return {
          pageUrl: resolved.pageUrl,
          content: result.content,
          truncated: result.truncated,
        };
      } catch (error) {
        logger.warn("Error in readInboxZeroDocs tool", { error });
        return {
          error:
            "Could not fetch Inbox Zero documentation right now. Users can check https://docs.getinboxzero.com.",
        };
      }
    },
  });

export type ReadInboxZeroDocsTool = InferUITool<
  ReturnType<typeof readInboxZeroDocsTool>
>;

/** @internal Exported for testing */
export function clearDocsIndexCache() {
  cachedIndex = null;
}

/** @internal Exported for testing */
export function resolveAllowedDocsUrl(
  rawUrl: string,
): { fetchUrl: string; pageUrl: string } | null {
  const trimmed = rawUrl.trim();
  let decodedRaw: string;
  try {
    decodedRaw = decodeURIComponent(trimmed);
  } catch {
    return null;
  }
  if (decodedRaw.includes("..") || decodedRaw.includes("\\")) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search) return null;

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_DOCS_HOSTS.has(host)) return null;

  const normalizedHost =
    host === "getinboxzero.com" ? "www.getinboxzero.com" : host;

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (
    decodedPathname.includes("\\") ||
    decodedPathname.split("/").some((segment) => segment === "..")
  ) {
    return null;
  }

  const trimmedPath =
    parsed.pathname.length > 1
      ? parsed.pathname.replace(/\/+$/, "")
      : parsed.pathname;

  if (normalizedHost === "docs.getinboxzero.com") {
    const isTextAsset =
      trimmedPath === "/" ||
      trimmedPath.endsWith(".md") ||
      trimmedPath.endsWith(".txt");
    const fetchPath = isTextAsset ? trimmedPath : `${trimmedPath}.md`;
    const publicPath = trimmedPath.endsWith(".md")
      ? trimmedPath.slice(0, -3) || "/"
      : trimmedPath;
    return {
      fetchUrl: `https://${normalizedHost}${fetchPath}`,
      pageUrl: `https://${normalizedHost}${publicPath}`,
    };
  }

  return {
    fetchUrl: `https://${normalizedHost}${trimmedPath}`,
    pageUrl: `https://${normalizedHost}${trimmedPath}`,
  };
}

async function loadDocsIndex(logger: Logger): Promise<string | null> {
  if (cachedIndex && Date.now() < cachedIndex.expiresAt) {
    return cachedIndex.content;
  }

  const results = await Promise.all(
    DOCS_INDEX_URLS.map(async (indexUrl) => {
      const result = await fetchAllowedDocsPage(indexUrl);
      if (!result.ok) {
        logger.warn("Failed to fetch Inbox Zero docs index", {
          indexUrl,
          reason: result.error,
        });
        return null;
      }
      return result.content.trim();
    }),
  );

  const sections = results.filter((section): section is string =>
    Boolean(section),
  );
  if (sections.length === 0) return null;

  const content = truncateText(
    sections.join("\n\n---\n\n"),
    MAX_DOCS_CONTENT_CHARS,
  ).text;
  cachedIndex = {
    content,
    expiresAt: Date.now() + INDEX_CACHE_TTL_MS,
  };
  return content;
}

async function fetchAllowedDocsPage(
  initialUrl: string,
): Promise<
  | { ok: true; content: string; truncated: boolean }
  | { ok: false; error: string }
> {
  let currentUrl = initialUrl;

  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
    const response = await fetch(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "text/markdown, text/plain;q=0.9, text/html;q=0.5",
      },
      signal: AbortSignal.timeout(DOCS_FETCH_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        return { ok: false, error: "Documentation redirect missing location." };
      }
      const nextResolved = resolveAllowedDocsUrl(
        new URL(location, currentUrl).toString(),
      );
      if (!nextResolved) {
        return {
          ok: false,
          error: "Documentation redirected outside allowed Inbox Zero hosts.",
        };
      }
      currentUrl = nextResolved.fetchUrl;
      continue;
    }

    if (!response.ok) {
      return {
        ok: false,
        error: `Documentation page returned HTTP ${response.status}.`,
      };
    }

    const contentType = response.headers.get("content-type") ?? "";
    const rawText = await response.text();
    const cleaned = contentType.includes("text/html")
      ? stripHtmlToText(rawText)
      : rawText.trim();

    if (!cleaned) {
      return { ok: false, error: "Documentation page was empty." };
    }

    const { text, truncated } = truncateText(cleaned, MAX_DOCS_CONTENT_CHARS);
    return { ok: true, content: text, truncated };
  }

  return {
    ok: false,
    error: "Too many redirects while loading documentation.",
  };
}

function stripHtmlToText(html: string): string {
  return convertHtmlToText(html, {
    wordwrap: false,
    selectors: [
      { selector: "script", format: "skip" },
      { selector: "style", format: "skip" },
      { selector: "noscript", format: "skip" },
      { selector: "h1", options: { uppercase: false } },
      { selector: "h2", options: { uppercase: false } },
      { selector: "h3", options: { uppercase: false } },
    ],
  })
    .replace(/\s+/g, " ")
    .trim();
}

function truncateText(text: string, maxChars: number) {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return {
    text: `${text.slice(0, maxChars).trimEnd()}\n\n[Truncated]`,
    truncated: true,
  };
}

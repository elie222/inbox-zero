import { NextResponse } from "next/server";
import { env } from "@/env";
import { hasCronSecret } from "@/utils/cron";
import { captureException } from "@/utils/error";
import { isIndexingAllowed } from "@/utils/indexing";
import {
  getSitemapUrlsModifiedSince,
  submitUrlsToIndexNow,
} from "@/utils/indexnow";
import { withError } from "@/utils/middleware";

// Runs daily, so a little overlap keeps late edits from being skipped.
const LOOKBACK_MS = 25 * 60 * 60 * 1000;

export const maxDuration = 60;

export const GET = withError("cron/indexnow", async (request) => {
  if (!hasCronSecret(request)) {
    captureException(new Error("Unauthorized request: api/cron/indexnow"));
    return new Response("Unauthorized", { status: 401 });
  }

  const baseUrl = env.NEXT_PUBLIC_BASE_URL;
  if (!env.INDEXNOW_KEY || !isIndexingAllowed(baseUrl)) {
    return NextResponse.json({ skipped: true });
  }

  const sitemapResponse = await fetch(`${baseUrl}/sitemap.xml`, {
    cache: "no-store",
  });
  if (!sitemapResponse.ok) {
    throw new Error(`Sitemap fetch failed with ${sitemapResponse.status}`);
  }

  const urls = getSitemapUrlsModifiedSince(
    await sitemapResponse.text(),
    new Date(Date.now() - LOOKBACK_MS),
  );

  const { submitted } = await submitUrlsToIndexNow({
    baseUrl,
    key: env.INDEXNOW_KEY,
    urls,
  });

  request.logger.info("Submitted URLs to IndexNow", { submitted });
  return NextResponse.json({ submitted });
});

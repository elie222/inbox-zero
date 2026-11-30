import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  appendVaryAccept,
  prefersMarkdown,
} from "@/utils/agent-markdown/accept";
import {
  getMarkdownForPath,
  markdownResponse,
} from "@/utils/agent-markdown/content";
import { BRAND_NAME, SUPPORT_EMAIL } from "@/utils/branding";
import {
  LANDING_LOCALE_HEADER,
  landingLocaleHeaderValue,
} from "@/utils/i18n/landing";

export function proxy(request: NextRequest) {
  const requestHeaders = withLandingLocale(request);

  if (!isMarkdownPath(request.nextUrl.pathname)) {
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  if (isNextInternalRequest(request)) {
    return withVaryAccept(
      NextResponse.next({ request: { headers: requestHeaders } }),
    );
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return withVaryAccept(
      NextResponse.next({ request: { headers: requestHeaders } }),
    );
  }

  if (!prefersMarkdown(request.headers.get("accept"))) {
    return withVaryAccept(
      NextResponse.next({ request: { headers: requestHeaders } }),
    );
  }

  const pageMarkdown = getMarkdownForPath(
    request.nextUrl.pathname,
    request.nextUrl.origin,
    { brandName: BRAND_NAME, supportEmail: SUPPORT_EMAIL },
  );
  if (pageMarkdown) {
    return markdownResponse(pageMarkdown);
  }

  return withVaryAccept(
    NextResponse.next({ request: { headers: requestHeaders } }),
  );
}

export const config = {
  // Every document request, so the locale header is derived from the URL and
  // a client-supplied value cannot relabel another page. Static files and API
  // routes do not render the root layout.
  matcher: [
    "/((?!api/|_next/static|_next/image|ingest/|_proxy/|_vercel/|monitoring(?:/|$)|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|xml|json|webmanifest|woff|woff2|mp4)$).*)",
  ],
};

function withLandingLocale(request: NextRequest): Headers {
  const headers = new Headers(request.headers);
  const locale = landingLocaleHeaderValue(request.nextUrl.pathname);
  if (locale) headers.set(LANDING_LOCALE_HEADER, locale);
  else headers.delete(LANDING_LOCALE_HEADER);
  return headers;
}

function isMarkdownPath(pathname: string): boolean {
  const path =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  return path === "/" || path === "/pricing";
}

function isNextInternalRequest(request: NextRequest): boolean {
  return (
    request.headers.has("rsc") ||
    request.headers.has("next-router-state-tree") ||
    request.headers.has("next-router-prefetch") ||
    request.headers.has("next-router-segment-prefetch")
  );
}

function withVaryAccept(response: NextResponse): NextResponse {
  appendVaryAccept(response.headers);
  return response;
}

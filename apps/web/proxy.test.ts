import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { LANDING_LOCALES } from "@/utils/i18n/landing";
import { config, proxy } from "./proxy";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("proxy matcher", () => {
  it("runs for document routes, including localized landing pages", () => {
    expect(matchesProxy("/")).toBe(true);
    expect(matchesProxy("/pricing")).toBe(true);
    expect(matchesProxy("/pricing/")).toBe(true);
    expect(matchesProxy("/about")).toBe(true);
    expect(matchesProxy("/missing-page")).toBe(true);
    for (const locale of LANDING_LOCALES) {
      expect(matchesProxy(`/${locale}`)).toBe(true);
      expect(matchesProxy(`/${locale}/about`)).toBe(true);
    }
  });

  it("skips only the static file prefix and the image optimizer path", () => {
    expect(matchesProxy("/_next/static/chunk.js")).toBe(false);
    expect(matchesProxy("/_next/static/missing.js")).toBe(false);
    expect(matchesProxy("/_next/image")).toBe(false);
  });

  it("still runs for misses that render not-found inside the root layout", () => {
    expect(matchesProxy("/missing.txt")).toBe(true);
    expect(matchesProxy("/llms.txt")).toBe(true);
    expect(matchesProxy("/sitemap.xml")).toBe(true);
    expect(matchesProxy("/_next/static")).toBe(true);
    expect(matchesProxy("/_next/static-missing.txt")).toBe(true);
    expect(matchesProxy("/_next/image/photo.png")).toBe(true);
    expect(matchesProxy("/_next/image-missing.txt")).toBe(true);
    expect(matchesProxy("/api/definitely-not-a-route")).toBe(true);
    expect(matchesProxy("/api/v1/rules")).toBe(true);
    expect(matchesProxy("/_proxy/missing")).toBe(true);
    expect(matchesProxy("/_vercel/insights/script.js")).toBe(true);
    expect(matchesProxy("/ingest/e")).toBe(true);
    expect(matchesProxy("/monitoring")).toBe(true);
  });
});

describe("proxy content negotiation", () => {
  it("returns markdown when explicitly preferred", async () => {
    const response = proxy(
      new NextRequest("https://www.getinboxzero.com/", {
        headers: { Accept: "text/markdown, text/html;q=0.8" },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/markdown; charset=utf-8",
    );
    expect(response.headers.get("vary")).toBe("Accept");
    await expect(response.text()).resolves.toContain("# Inbox Zero");
  });

  it("passes browser requests through and advertises negotiation", () => {
    const response = proxy(
      new NextRequest("https://www.getinboxzero.com/pricing", {
        headers: { Accept: "text/html,application/xhtml+xml" },
      }),
    );

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("vary")).toBe("Accept");
  });

  it("sets the landing locale from the URL and drops a spoofed header", () => {
    const localized = proxy(
      new NextRequest("https://www.getinboxzero.com/de/about", {
        headers: { Accept: "text/html" },
      }),
    );
    expect(localized.headers.get("x-middleware-next")).toBe("1");
    expect(localized.headers.get("x-middleware-request-x-landing-locale")).toBe(
      "de",
    );

    const regional = proxy(
      new NextRequest("https://www.getinboxzero.com/pt-BR"),
    );
    expect(regional.headers.get("x-middleware-request-x-landing-locale")).toBe(
      "pt-BR",
    );

    const spoofed = proxy(
      new NextRequest("https://www.getinboxzero.com/pricing", {
        headers: {
          Accept: "text/html",
          "x-landing-locale": "fr",
        },
      }),
    );
    // A header omitted from the override list is dropped from the forwarded
    // request, so a client cannot stamp a locale onto an English URL.
    expect(
      spoofed.headers.get("x-middleware-override-headers")?.split(","),
    ).not.toContain("x-landing-locale");
    expect(spoofed.headers.get("x-middleware-request-x-landing-locale")).toBe(
      null,
    );
    expect(spoofed.headers.get("vary")).toBe("Accept");

    const missingFile = proxy(
      new NextRequest("https://www.getinboxzero.com/missing.txt", {
        headers: { "x-landing-locale": "de" },
      }),
    );
    expect(
      missingFile.headers.get("x-middleware-override-headers")?.split(","),
    ).not.toContain("x-landing-locale");
  });

  it("never replaces RSC responses with markdown", () => {
    const response = proxy(
      new NextRequest("https://www.getinboxzero.com/", {
        headers: { Accept: "text/markdown", RSC: "1" },
      }),
    );

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("vary")).toBe("Accept");
  });
});

describe("proxy server action deployment id", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("stamps the deployment id on Server Action responses", () => {
    vi.stubEnv("NEXT_DEPLOYMENT_ID", "dpl_current");

    const response = proxy(serverActionRequest("/account-id/mail"));

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("x-nextjs-deployment-id")).toBe("dpl_current");
  });

  it("stamps Server Actions posted to a markdown-negotiated path", () => {
    vi.stubEnv("NEXT_DEPLOYMENT_ID", "dpl_current");

    const response = proxy(serverActionRequest("/"));

    expect(response.headers.get("x-nextjs-deployment-id")).toBe("dpl_current");
    expect(response.headers.get("vary")).toBe("Accept");
  });

  it("keeps markdown negotiation for a GET carrying a forged action header", async () => {
    vi.stubEnv("NEXT_DEPLOYMENT_ID", "dpl_current");

    const response = proxy(
      new NextRequest("https://www.getinboxzero.com/", {
        headers: { Accept: "text/markdown", "next-action": "forged" },
      }),
    );

    expect(response.headers.get("vary")).toBe("Accept");
    expect(response.headers.get("x-nextjs-deployment-id")).toBeNull();
    await expect(response.text()).resolves.toContain("# Inbox Zero");
  });

  it("leaves other requests and unset deployments alone", () => {
    vi.stubEnv("NEXT_DEPLOYMENT_ID", "dpl_current");
    expect(
      proxy(
        new NextRequest("https://www.getinboxzero.com/account-id/mail"),
      ).headers.get("x-nextjs-deployment-id"),
    ).toBeNull();

    vi.stubEnv("NEXT_DEPLOYMENT_ID", "");
    expect(
      proxy(serverActionRequest("/account-id/mail")).headers.get(
        "x-nextjs-deployment-id",
      ),
    ).toBeNull();
  });
});

function serverActionRequest(path: string) {
  return new NextRequest(`https://www.getinboxzero.com${path}`, {
    method: "POST",
    headers: { "next-action": "action-id", Accept: "text/x-component" },
  });
}

function matchesProxy(url: string) {
  return unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
}

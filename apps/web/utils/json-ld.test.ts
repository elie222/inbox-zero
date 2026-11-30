import { describe, expect, it } from "vitest";
import { env } from "@/env";
import { buildSiteJsonLd } from "@/utils/json-ld";
import { applyLandingLocaleToSiteGraph } from "@/utils/json-ld-locale";

describe("buildSiteJsonLd", () => {
  it("keeps the English graph on the company homepage", () => {
    const graph = nodes(buildSiteJsonLd("en"));

    expect(graph.Organization.url).toBe(env.NEXT_PUBLIC_BASE_URL);
    expect(graph.Organization).not.toHaveProperty("inLanguage");
    expect(graph.WebSite.url).toBe(env.NEXT_PUBLIC_BASE_URL);
    expect(graph.WebSite).not.toHaveProperty("inLanguage");
    expect(graph.SoftwareApplication.url).toBe(env.NEXT_PUBLIC_BASE_URL);
    expect(graph.SoftwareApplication).not.toHaveProperty("inLanguage");
  });

  it.each([
    "de",
    "fr",
    "pt-BR",
    "zh-CN",
  ] as const)("marks %s pages in that language and points WebSite at the localized home", (locale) => {
    const graph = nodes(buildSiteJsonLd(locale));
    const localizedHome = new URL(
      `/${locale}`,
      env.NEXT_PUBLIC_BASE_URL,
    ).toString();

    expect(graph.Organization.url).toBe(env.NEXT_PUBLIC_BASE_URL);
    expect(graph.Organization).not.toHaveProperty("inLanguage");
    expect(graph.WebSite.url).toBe(localizedHome);
    expect(graph.WebSite.inLanguage).toBe(locale);
    expect(graph.SoftwareApplication.url).toBe(env.NEXT_PUBLIC_BASE_URL);
    expect(graph.SoftwareApplication.inLanguage).toBe(locale);
  });

  it("matches a client navigation that rewrites an existing graph", () => {
    const baseUrl = env.NEXT_PUBLIC_BASE_URL;
    const english = JSON.parse(JSON.stringify(buildSiteJsonLd("en")));
    const german = JSON.parse(JSON.stringify(buildSiteJsonLd("de")));

    expect(applyLandingLocaleToSiteGraph(english, "de", baseUrl)).toEqual(
      german,
    );
    expect(applyLandingLocaleToSiteGraph(german, "fr", baseUrl)).toEqual(
      JSON.parse(JSON.stringify(buildSiteJsonLd("fr"))),
    );
    expect(applyLandingLocaleToSiteGraph(german, "en", baseUrl)).toEqual(
      english,
    );
  });
});

function nodes(graph: ReturnType<typeof buildSiteJsonLd>) {
  const list = graph["@graph"];
  if (!list) throw new Error("missing @graph");
  const typed = list as Array<{
    "@type"?: string;
    url?: string;
    inLanguage?: string;
  }>;
  return {
    Organization: typed.find((node) => node["@type"] === "Organization")!,
    WebSite: typed.find((node) => node["@type"] === "WebSite")!,
    SoftwareApplication: typed.find(
      (node) => node["@type"] === "SoftwareApplication",
    )!,
  };
}

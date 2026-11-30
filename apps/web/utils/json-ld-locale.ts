import { localizeLandingHref } from "@/utils/i18n/landing";
import { DEFAULT_LOCALE, type Locale } from "@/utils/i18n/locales";

type JsonLdNode = {
  "@type"?: string;
  url?: string;
  inLanguage?: string;
};

type JsonLdGraph = {
  "@graph"?: JsonLdNode[];
};

/**
 * Rewrites the site graph for a landing locale. Organization stays on the
 * company homepage. Safe to apply to an English graph or one already localized.
 */
export function applyLandingLocaleToSiteGraph(
  graph: JsonLdGraph,
  locale: Locale,
  baseUrl: string,
): JsonLdGraph {
  const localized = locale !== DEFAULT_LOCALE;
  const websiteUrl = localized
    ? new URL(localizeLandingHref("/", locale), baseUrl).toString()
    : baseUrl;

  return {
    ...graph,
    "@graph": graph["@graph"]?.map((node) => {
      if (node["@type"] === "WebSite") {
        return localizedNode(node, websiteUrl, locale, localized);
      }
      if (node["@type"] === "SoftwareApplication") {
        return localizedNode(node, node.url, locale, localized);
      }
      return node;
    }),
  };
}

function localizedNode(
  node: JsonLdNode,
  url: string | undefined,
  locale: Locale,
  localized: boolean,
): JsonLdNode {
  const { inLanguage: _inLanguage, ...rest } = node;
  if (!localized) return { ...rest, url };
  return { ...rest, url, inLanguage: locale };
}

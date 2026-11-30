import { describe, expect, it } from "vitest";
import {
  getLandingAlternates,
  LANDING_LOCALES,
  landingLocaleHeaderValue,
  localizeLandingHref,
  parseLandingPathname,
} from "@/utils/i18n/landing";

describe("localizeLandingHref", () => {
  it("prefixes translated landing pages with the locale", () => {
    expect(localizeLandingHref("/pricing", "es")).toBe("/es/pricing");
    expect(localizeLandingHref("/", "de")).toBe("/de");
    expect(localizeLandingHref("/pricing?plan=pro#faq", "fr")).toBe(
      "/fr/pricing?plan=pro#faq",
    );
  });

  it("keeps English, external links and untranslated pages as they are", () => {
    expect(localizeLandingHref("/pricing", "en")).toBe("/pricing");
    expect(localizeLandingHref("/login", "es")).toBe("/login");
    expect(localizeLandingHref("https://example.com", "es")).toBe(
      "https://example.com",
    );
    expect(localizeLandingHref("#faq", "es")).toBe("#faq");
  });
});

describe("parseLandingPathname", () => {
  it("splits the locale prefix from the path", () => {
    expect(parseLandingPathname("/pt-BR/pricing")).toEqual({
      locale: "pt-BR",
      path: "/pricing",
    });
    expect(parseLandingPathname("/es")).toEqual({ locale: "es", path: "/" });
    expect(parseLandingPathname("/l/es/pricing")).toEqual({
      locale: "es",
      path: "/pricing",
    });
    expect(parseLandingPathname("/pricing")).toEqual({
      locale: "en",
      path: "/pricing",
    });
  });
});

describe("landingLocaleHeaderValue", () => {
  it("returns the locale for public and rewritten landing URLs", () => {
    expect(landingLocaleHeaderValue("/de")).toBe("de");
    expect(landingLocaleHeaderValue("/de/about")).toBe("de");
    expect(landingLocaleHeaderValue("/pt-BR/pricing")).toBe("pt-BR");
    expect(landingLocaleHeaderValue("/l/zh-CN/about")).toBe("zh-CN");
    for (const locale of LANDING_LOCALES) {
      expect(landingLocaleHeaderValue(`/${locale}`)).toBe(locale);
    }
  });

  it("returns null for English and non-landing paths", () => {
    expect(landingLocaleHeaderValue("/")).toBeNull();
    expect(landingLocaleHeaderValue("/pricing")).toBeNull();
    expect(landingLocaleHeaderValue("/about")).toBeNull();
    expect(landingLocaleHeaderValue("/login")).toBeNull();
  });
});

describe("getLandingAlternates", () => {
  it("lists every language and points the canonical at the current one", () => {
    expect(getLandingAlternates("/pricing", "es")).toEqual({
      canonical: "/es/pricing",
      languages: {
        "x-default": "/pricing",
        en: "/pricing",
        es: "/es/pricing",
        fr: "/fr/pricing",
        de: "/de/pricing",
        "pt-BR": "/pt-BR/pricing",
        it: "/it/pricing",
        nl: "/nl/pricing",
        pl: "/pl/pricing",
        tr: "/tr/pricing",
        ja: "/ja/pricing",
        ko: "/ko/pricing",
        "zh-CN": "/zh-CN/pricing",
      },
    });
  });

  it("only sets a canonical for pages without translations", () => {
    expect(getLandingAlternates("/login", "en")).toEqual({
      canonical: "/login",
    });
  });
});

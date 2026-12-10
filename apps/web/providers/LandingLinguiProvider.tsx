import type { Messages } from "@lingui/core";
import type { ComponentType, ReactNode } from "react";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";
import { LandingLinguiCatalogDe } from "@/providers/lingui/landing-de";
import { LandingLinguiCatalogEn } from "@/providers/lingui/landing-en";
import { LandingLinguiCatalogEs } from "@/providers/lingui/landing-es";
import { LandingLinguiCatalogFr } from "@/providers/lingui/landing-fr";
import { LandingLinguiCatalogIt } from "@/providers/lingui/landing-it";
import { LandingLinguiCatalogJa } from "@/providers/lingui/landing-ja";
import { LandingLinguiCatalogKo } from "@/providers/lingui/landing-ko";
import { LandingLinguiCatalogNl } from "@/providers/lingui/landing-nl";
import { LandingLinguiCatalogPl } from "@/providers/lingui/landing-pl";
import { LandingLinguiCatalogPtBR } from "@/providers/lingui/landing-pt-BR";
import { LandingLinguiCatalogTr } from "@/providers/lingui/landing-tr";
import { LandingLinguiCatalogZhCN } from "@/providers/lingui/landing-zh-CN";
import type { Locale } from "@/utils/i18n/locales";

const landingLinguiCatalogs: Record<Locale, ComponentType> = {
  en: LandingLinguiCatalogEn,
  es: LandingLinguiCatalogEs,
  fr: LandingLinguiCatalogFr,
  de: LandingLinguiCatalogDe,
  "pt-BR": LandingLinguiCatalogPtBR,
  it: LandingLinguiCatalogIt,
  nl: LandingLinguiCatalogNl,
  pl: LandingLinguiCatalogPl,
  tr: LandingLinguiCatalogTr,
  ja: LandingLinguiCatalogJa,
  ko: LandingLinguiCatalogKo,
  "zh-CN": LandingLinguiCatalogZhCN,
};

// Keeps the shared landing catalog in a cacheable per-locale client chunk so
// static marketing HTML does not inline the message table on every page.
export function LandingLinguiProvider({
  locale,
  extraMessages,
  children,
}: {
  locale: Locale;
  extraMessages?: Messages;
  children: ReactNode;
}) {
  const Catalog = landingLinguiCatalogs[locale];
  return (
    <>
      <Catalog />
      <LinguiClientProvider
        locale={locale}
        catalogKind="landing"
        extraMessages={extraMessages}
      >
        {children}
      </LinguiClientProvider>
    </>
  );
}

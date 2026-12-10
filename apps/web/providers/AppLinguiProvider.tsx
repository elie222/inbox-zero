import type { ComponentType, ReactNode } from "react";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";
import { AppLinguiCatalogDe } from "@/providers/lingui/app-de";
import { AppLinguiCatalogEn } from "@/providers/lingui/app-en";
import { AppLinguiCatalogEs } from "@/providers/lingui/app-es";
import { AppLinguiCatalogFr } from "@/providers/lingui/app-fr";
import { AppLinguiCatalogIt } from "@/providers/lingui/app-it";
import { AppLinguiCatalogJa } from "@/providers/lingui/app-ja";
import { AppLinguiCatalogKo } from "@/providers/lingui/app-ko";
import { AppLinguiCatalogNl } from "@/providers/lingui/app-nl";
import { AppLinguiCatalogPl } from "@/providers/lingui/app-pl";
import { AppLinguiCatalogPtBR } from "@/providers/lingui/app-pt-BR";
import { AppLinguiCatalogTr } from "@/providers/lingui/app-tr";
import { AppLinguiCatalogZhCN } from "@/providers/lingui/app-zh-CN";
import type { Locale } from "@/utils/i18n/locales";

const appLinguiCatalogs: Record<Locale, ComponentType> = {
  en: AppLinguiCatalogEn,
  es: AppLinguiCatalogEs,
  fr: AppLinguiCatalogFr,
  de: AppLinguiCatalogDe,
  "pt-BR": AppLinguiCatalogPtBR,
  it: AppLinguiCatalogIt,
  nl: AppLinguiCatalogNl,
  pl: AppLinguiCatalogPl,
  tr: AppLinguiCatalogTr,
  ja: AppLinguiCatalogJa,
  ko: AppLinguiCatalogKo,
  "zh-CN": AppLinguiCatalogZhCN,
};

// Loads only the active locale's ~200 KB catalog via an immutable client chunk
// while keeping a single stable LinguiClientProvider wrapper so language
// switches never remount the app subtree.
export function AppLinguiProvider({
  locale,
  children,
}: {
  locale: Locale;
  children: ReactNode;
}) {
  const Catalog = appLinguiCatalogs[locale];
  return (
    <>
      <Catalog />
      <LinguiClientProvider locale={locale} catalogKind="app">
        {children}
      </LinguiClientProvider>
    </>
  );
}

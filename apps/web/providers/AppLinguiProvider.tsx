import type { ComponentType, ReactNode } from "react";
import { AppLinguiProviderDe } from "@/providers/lingui/app-de";
import { AppLinguiProviderEn } from "@/providers/lingui/app-en";
import { AppLinguiProviderEs } from "@/providers/lingui/app-es";
import { AppLinguiProviderFr } from "@/providers/lingui/app-fr";
import { AppLinguiProviderIt } from "@/providers/lingui/app-it";
import { AppLinguiProviderJa } from "@/providers/lingui/app-ja";
import { AppLinguiProviderKo } from "@/providers/lingui/app-ko";
import { AppLinguiProviderNl } from "@/providers/lingui/app-nl";
import { AppLinguiProviderPl } from "@/providers/lingui/app-pl";
import { AppLinguiProviderPtBR } from "@/providers/lingui/app-pt-BR";
import { AppLinguiProviderTr } from "@/providers/lingui/app-tr";
import { AppLinguiProviderZhCN } from "@/providers/lingui/app-zh-CN";
import type { Locale } from "@/utils/i18n/locales";

const appLinguiProviders: Record<
  Locale,
  ComponentType<{ children: ReactNode }>
> = {
  en: AppLinguiProviderEn,
  es: AppLinguiProviderEs,
  fr: AppLinguiProviderFr,
  de: AppLinguiProviderDe,
  "pt-BR": AppLinguiProviderPtBR,
  it: AppLinguiProviderIt,
  nl: AppLinguiProviderNl,
  pl: AppLinguiProviderPl,
  tr: AppLinguiProviderTr,
  ja: AppLinguiProviderJa,
  ko: AppLinguiProviderKo,
  "zh-CN": AppLinguiProviderZhCN,
};

// Selecting a per-locale client wrapper on the server keeps the ~200 KB catalog
// in an immutable client JS chunk instead of inlining it into every RSC HTML
// payload and Server Action re-render.
export function AppLinguiProvider({
  locale,
  children,
}: {
  locale: Locale;
  children: ReactNode;
}) {
  const Provider = appLinguiProviders[locale];
  return <Provider>{children}</Provider>;
}

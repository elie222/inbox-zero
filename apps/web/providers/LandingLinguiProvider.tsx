import type { Messages } from "@lingui/core";
import type { ComponentType, ReactNode } from "react";
import { LandingLinguiProviderDe } from "@/providers/lingui/landing-de";
import { LandingLinguiProviderEn } from "@/providers/lingui/landing-en";
import { LandingLinguiProviderEs } from "@/providers/lingui/landing-es";
import { LandingLinguiProviderFr } from "@/providers/lingui/landing-fr";
import { LandingLinguiProviderIt } from "@/providers/lingui/landing-it";
import { LandingLinguiProviderJa } from "@/providers/lingui/landing-ja";
import { LandingLinguiProviderKo } from "@/providers/lingui/landing-ko";
import { LandingLinguiProviderNl } from "@/providers/lingui/landing-nl";
import { LandingLinguiProviderPl } from "@/providers/lingui/landing-pl";
import { LandingLinguiProviderPtBR } from "@/providers/lingui/landing-pt-BR";
import { LandingLinguiProviderTr } from "@/providers/lingui/landing-tr";
import { LandingLinguiProviderZhCN } from "@/providers/lingui/landing-zh-CN";
import type { Locale } from "@/utils/i18n/locales";

const landingLinguiProviders: Record<
  Locale,
  ComponentType<{ extraMessages?: Messages; children: ReactNode }>
> = {
  en: LandingLinguiProviderEn,
  es: LandingLinguiProviderEs,
  fr: LandingLinguiProviderFr,
  de: LandingLinguiProviderDe,
  "pt-BR": LandingLinguiProviderPtBR,
  it: LandingLinguiProviderIt,
  nl: LandingLinguiProviderNl,
  pl: LandingLinguiProviderPl,
  tr: LandingLinguiProviderTr,
  ja: LandingLinguiProviderJa,
  ko: LandingLinguiProviderKo,
  "zh-CN": LandingLinguiProviderZhCN,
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
  const Provider = landingLinguiProviders[locale];
  return <Provider extraMessages={extraMessages}>{children}</Provider>;
}

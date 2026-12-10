"use client";

import { type Messages, setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { type ReactNode, useEffect, useMemo } from "react";
import {
  type CatalogKind,
  getRegisteredCatalog,
} from "@/providers/lingui/catalog-store";
import { DEFAULT_LOCALE, type Locale } from "@/utils/i18n/locales";

export function LinguiClientProvider({
  locale,
  messages,
  catalogKind,
  extraMessages,
  children,
}: {
  locale: Locale;
  messages?: Messages;
  catalogKind?: CatalogKind;
  extraMessages?: Messages;
  children: ReactNode;
}) {
  // Rebuilt only when the locale changes. Every server re-render of the layout
  // (refreshes, revalidated actions) sends a new copy of the same catalog, and a
  // new instance would change `t` and re-run every effect that depends on it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a locale's catalog never changes at runtime
  const i18n = useMemo(() => {
    const baseMessages =
      messages ??
      (catalogKind ? getRegisteredCatalog(catalogKind, locale) : {});
    const resolvedMessages = extraMessages
      ? { ...baseMessages, ...extraMessages }
      : baseMessages;
    return setupI18n({ locale, messages: { [locale]: resolvedMessages } });
  }, [locale, catalogKind, extraMessages]);

  // Localized landing URLs set lang in the root layout. This still updates it
  // on client navigations and for the app locale cookie, and restores English
  // when the provider unmounts.
  useEffect(() => {
    document.documentElement.lang = locale;
    return () => {
      document.documentElement.lang = DEFAULT_LOCALE;
    };
  }, [locale]);

  return <I18nProvider i18n={i18n}>{children}</I18nProvider>;
}

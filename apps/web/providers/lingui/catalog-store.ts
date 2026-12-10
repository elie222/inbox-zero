"use client";

import type { Messages } from "@lingui/core";
import type { Locale } from "@/utils/i18n/locales";

export type CatalogKind = "app" | "landing";

const appCatalogs = new Map<Locale, Messages>();
const landingCatalogs = new Map<Locale, Messages>();

export function registerAppCatalog(locale: Locale, messages: Messages) {
  appCatalogs.set(locale, messages);
}

export function registerLandingCatalog(locale: Locale, messages: Messages) {
  landingCatalogs.set(locale, messages);
}

export function getRegisteredCatalog(
  kind: CatalogKind,
  locale: Locale,
): Messages {
  const store = kind === "app" ? appCatalogs : landingCatalogs;
  return store.get(locale) ?? {};
}

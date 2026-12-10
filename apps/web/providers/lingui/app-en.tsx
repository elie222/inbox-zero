"use client";

import { messages as landingMessages } from "@/locales/en/landing.po";
import { messages as appMessages } from "@/locales/en/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("en", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogEn() {
  return null;
}

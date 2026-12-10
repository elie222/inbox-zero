"use client";

import { messages as landingMessages } from "@/locales/tr/landing.po";
import { messages as appMessages } from "@/locales/tr/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("tr", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogTr() {
  return null;
}

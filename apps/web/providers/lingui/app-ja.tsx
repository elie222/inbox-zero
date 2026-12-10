"use client";

import { messages as landingMessages } from "@/locales/ja/landing.po";
import { messages as appMessages } from "@/locales/ja/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("ja", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogJa() {
  return null;
}

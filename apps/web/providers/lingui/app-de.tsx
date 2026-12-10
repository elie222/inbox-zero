"use client";

import { messages as landingMessages } from "@/locales/de/landing.po";
import { messages as appMessages } from "@/locales/de/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("de", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogDe() {
  return null;
}

"use client";

import { messages as landingMessages } from "@/locales/pl/landing.po";
import { messages as appMessages } from "@/locales/pl/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("pl", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogPl() {
  return null;
}

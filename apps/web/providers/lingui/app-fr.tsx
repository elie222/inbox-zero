"use client";

import { messages as landingMessages } from "@/locales/fr/landing.po";
import { messages as appMessages } from "@/locales/fr/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("fr", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogFr() {
  return null;
}

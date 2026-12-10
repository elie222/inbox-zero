"use client";

import { messages as landingMessages } from "@/locales/es/landing.po";
import { messages as appMessages } from "@/locales/es/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("es", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogEs() {
  return null;
}

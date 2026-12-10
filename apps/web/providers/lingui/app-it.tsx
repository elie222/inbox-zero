"use client";

import { messages as landingMessages } from "@/locales/it/landing.po";
import { messages as appMessages } from "@/locales/it/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("it", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogIt() {
  return null;
}

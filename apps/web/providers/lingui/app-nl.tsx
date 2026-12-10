"use client";

import { messages as landingMessages } from "@/locales/nl/landing.po";
import { messages as appMessages } from "@/locales/nl/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("nl", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogNl() {
  return null;
}

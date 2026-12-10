"use client";

import { messages as landingMessages } from "@/locales/ko/landing.po";
import { messages as appMessages } from "@/locales/ko/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("ko", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogKo() {
  return null;
}

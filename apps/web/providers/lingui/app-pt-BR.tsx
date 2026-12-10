"use client";

import { messages as landingMessages } from "@/locales/pt-BR/landing.po";
import { messages as appMessages } from "@/locales/pt-BR/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("pt-BR", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogPtBR() {
  return null;
}

"use client";

import { messages as landingMessages } from "@/locales/pt-BR/landing.po";
import { registerLandingCatalog } from "@/providers/lingui/catalog-store";

registerLandingCatalog("pt-BR", landingMessages);

export function LandingLinguiCatalogPtBR() {
  return null;
}

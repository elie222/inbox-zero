"use client";

import { messages as landingMessages } from "@/locales/es/landing.po";
import { registerLandingCatalog } from "@/providers/lingui/catalog-store";

registerLandingCatalog("es", landingMessages);

export function LandingLinguiCatalogEs() {
  return null;
}

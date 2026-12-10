"use client";

import { messages as landingMessages } from "@/locales/fr/landing.po";
import { registerLandingCatalog } from "@/providers/lingui/catalog-store";

registerLandingCatalog("fr", landingMessages);

export function LandingLinguiCatalogFr() {
  return null;
}

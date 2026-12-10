"use client";

import { messages as landingMessages } from "@/locales/en/landing.po";
import { registerLandingCatalog } from "@/providers/lingui/catalog-store";

registerLandingCatalog("en", landingMessages);

export function LandingLinguiCatalogEn() {
  return null;
}

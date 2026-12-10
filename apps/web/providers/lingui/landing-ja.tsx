"use client";

import { messages as landingMessages } from "@/locales/ja/landing.po";
import { registerLandingCatalog } from "@/providers/lingui/catalog-store";

registerLandingCatalog("ja", landingMessages);

export function LandingLinguiCatalogJa() {
  return null;
}

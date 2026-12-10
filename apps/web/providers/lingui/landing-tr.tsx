"use client";

import { messages as landingMessages } from "@/locales/tr/landing.po";
import { registerLandingCatalog } from "@/providers/lingui/catalog-store";

registerLandingCatalog("tr", landingMessages);

export function LandingLinguiCatalogTr() {
  return null;
}

"use client";

import { messages as landingMessages } from "@/locales/de/landing.po";
import { registerLandingCatalog } from "@/providers/lingui/catalog-store";

registerLandingCatalog("de", landingMessages);

export function LandingLinguiCatalogDe() {
  return null;
}

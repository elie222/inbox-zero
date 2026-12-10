"use client";

import { messages as landingMessages } from "@/locales/nl/landing.po";
import { registerLandingCatalog } from "@/providers/lingui/catalog-store";

registerLandingCatalog("nl", landingMessages);

export function LandingLinguiCatalogNl() {
  return null;
}

"use client";

import { messages as landingMessages } from "@/locales/ko/landing.po";
import { registerLandingCatalog } from "@/providers/lingui/catalog-store";

registerLandingCatalog("ko", landingMessages);

export function LandingLinguiCatalogKo() {
  return null;
}

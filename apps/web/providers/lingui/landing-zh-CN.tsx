"use client";

import { messages as landingMessages } from "@/locales/zh-CN/landing.po";
import { registerLandingCatalog } from "@/providers/lingui/catalog-store";

registerLandingCatalog("zh-CN", landingMessages);

export function LandingLinguiCatalogZhCN() {
  return null;
}

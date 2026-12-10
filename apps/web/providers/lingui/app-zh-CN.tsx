"use client";

import { messages as landingMessages } from "@/locales/zh-CN/landing.po";
import { messages as appMessages } from "@/locales/zh-CN/messages.po";
import { registerAppCatalog } from "@/providers/lingui/catalog-store";

registerAppCatalog("zh-CN", { ...landingMessages, ...appMessages });

export function AppLinguiCatalogZhCN() {
  return null;
}

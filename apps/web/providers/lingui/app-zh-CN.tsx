"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/zh-CN/landing.po";
import { messages as appMessages } from "@/locales/zh-CN/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderZhCN({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="zh-CN" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

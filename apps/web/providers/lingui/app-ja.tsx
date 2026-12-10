"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/ja/landing.po";
import { messages as appMessages } from "@/locales/ja/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderJa({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="ja" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

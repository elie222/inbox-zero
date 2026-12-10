"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/tr/landing.po";
import { messages as appMessages } from "@/locales/tr/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderTr({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="tr" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

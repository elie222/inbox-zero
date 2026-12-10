"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/en/landing.po";
import { messages as appMessages } from "@/locales/en/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderEn({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="en" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

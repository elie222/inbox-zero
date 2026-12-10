"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/nl/landing.po";
import { messages as appMessages } from "@/locales/nl/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderNl({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="nl" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

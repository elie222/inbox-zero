"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/fr/landing.po";
import { messages as appMessages } from "@/locales/fr/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderFr({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="fr" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

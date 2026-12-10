"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/pl/landing.po";
import { messages as appMessages } from "@/locales/pl/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderPl({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="pl" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

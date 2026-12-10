"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/it/landing.po";
import { messages as appMessages } from "@/locales/it/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderIt({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="it" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

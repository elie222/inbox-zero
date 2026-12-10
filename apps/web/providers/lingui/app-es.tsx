"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/es/landing.po";
import { messages as appMessages } from "@/locales/es/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderEs({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="es" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

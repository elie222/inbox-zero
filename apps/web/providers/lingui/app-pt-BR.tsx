"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/pt-BR/landing.po";
import { messages as appMessages } from "@/locales/pt-BR/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderPtBR({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="pt-BR" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

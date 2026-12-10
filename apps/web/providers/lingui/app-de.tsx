"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/de/landing.po";
import { messages as appMessages } from "@/locales/de/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderDe({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="de" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

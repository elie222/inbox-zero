"use client";

import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/ko/landing.po";
import { messages as appMessages } from "@/locales/ko/messages.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

const messages = { ...landingMessages, ...appMessages };

export function AppLinguiProviderKo({ children }: { children: ReactNode }) {
  return (
    <LinguiClientProvider locale="ko" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

"use client";

import type { Messages } from "@lingui/core";
import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/es/landing.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

export function LandingLinguiProviderEs({
  extraMessages,
  children,
}: {
  extraMessages?: Messages;
  children: ReactNode;
}) {
  const messages = extraMessages
    ? { ...landingMessages, ...extraMessages }
    : landingMessages;

  return (
    <LinguiClientProvider locale="es" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

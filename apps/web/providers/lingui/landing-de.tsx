"use client";

import type { Messages } from "@lingui/core";
import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/de/landing.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

export function LandingLinguiProviderDe({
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
    <LinguiClientProvider locale="de" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

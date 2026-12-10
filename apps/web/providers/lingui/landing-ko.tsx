"use client";

import type { Messages } from "@lingui/core";
import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/ko/landing.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

export function LandingLinguiProviderKo({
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
    <LinguiClientProvider locale="ko" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

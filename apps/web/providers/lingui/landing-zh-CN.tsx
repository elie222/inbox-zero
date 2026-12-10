"use client";

import type { Messages } from "@lingui/core";
import type { ReactNode } from "react";
import { messages as landingMessages } from "@/locales/zh-CN/landing.po";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";

export function LandingLinguiProviderZhCN({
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
    <LinguiClientProvider locale="zh-CN" messages={messages}>
      {children}
    </LinguiClientProvider>
  );
}

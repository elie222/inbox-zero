import type { Messages } from "@lingui/core";
import { BasicLayoutShell } from "@/components/layouts/BasicLayoutShell";
import { LandingLinguiProvider } from "@/providers/LandingLinguiProvider";
import { DEFAULT_LOCALE, type Locale } from "@/utils/i18n/locales";
import { initLandingLingui } from "@/utils/i18n/server";

// Every server-rendered landing page renders through this layout, so it sets
// the page's language for both Server and Client Components. Pages pass their
// own catalog in `messages` when they have one (e.g. the marketing pages).
export function BasicLayout({
  children,
  locale = DEFAULT_LOCALE,
  messages,
}: {
  children: React.ReactNode;
  locale?: Locale;
  messages?: Messages;
}) {
  initLandingLingui(locale, messages);

  return (
    <LandingLinguiProvider locale={locale} extraMessages={messages}>
      <BasicLayoutShell>{children}</BasicLayoutShell>
    </LandingLinguiProvider>
  );
}

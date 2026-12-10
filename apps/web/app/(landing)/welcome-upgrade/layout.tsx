import { AppLinguiProvider } from "@/providers/AppLinguiProvider";
import { getLocale } from "@/utils/i18n/server";

// The upgrade page renders the app's pricing components, which are translated.
export default async function WelcomeUpgradeLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const locale = await getLocale();

  return <AppLinguiProvider locale={locale}>{children}</AppLinguiProvider>;
}

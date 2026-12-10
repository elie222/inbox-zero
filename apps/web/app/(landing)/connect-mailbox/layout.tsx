import { AppLinguiProvider } from "@/providers/AppLinguiProvider";
import { getLocale } from "@/utils/i18n/server";

// The page renders the app's translated add-account card.
export default async function ConnectMailboxLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const locale = await getLocale();

  return <AppLinguiProvider locale={locale}>{children}</AppLinguiProvider>;
}

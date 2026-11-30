"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { landingLocaleHeaderValue } from "@/utils/i18n/landing";
import { applyLandingLocaleToSiteGraph } from "@/utils/json-ld-locale";
import { DEFAULT_LOCALE } from "@/utils/i18n/locales";

// The root layout does not re-render on client navigations, so the script it
// emitted keeps the first page's language. The language switcher uses a
// client link; this rewrites that one script to match the new URL.
export function SiteJsonLdLocale({ baseUrl }: { baseUrl: string }) {
  const pathname = usePathname();

  useEffect(() => {
    const script = document.getElementById("site-json-ld");
    if (!script?.textContent) return;
    const locale = landingLocaleHeaderValue(pathname) ?? DEFAULT_LOCALE;
    const next = JSON.stringify(
      applyLandingLocaleToSiteGraph(
        JSON.parse(script.textContent),
        locale,
        baseUrl,
      ),
    );
    if (script.textContent !== next) script.textContent = next;
  }, [pathname, baseUrl]);

  return null;
}

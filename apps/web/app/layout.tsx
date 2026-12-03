import { Suspense } from "react";
import type { Metadata } from "next";
import { headers } from "next/headers";

import { Analytics } from "@vercel/analytics/react";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { AxiomWebVitals } from "next-axiom";
import { GoogleTagManager } from "@next/third-parties/google";
import { Analytics as DubAnalytics } from "@dub/analytics/react";
import { Geist } from "next/font/google";
import localFont from "next/font/local";
import "../styles/globals.css";
import { PostHogPageview, PostHogProvider } from "@/providers/PostHogProvider";
import { env } from "@/env";
import { GlobalProviders } from "@/providers/GlobalProviders";
import { UTM } from "@/app/utm";
import { startupImage } from "@/app/startup-image";
import { Toaster } from "@/components/Toast";
import {
  CookieConsentBanner,
  WithCookieConsent,
} from "@/components/CookieConsent";
import { BRAND_NAME } from "@/utils/branding";
import { isIndexingAllowed } from "@/utils/indexing";
import { isMcpServerAvailable } from "@/utils/mcp/config";
import { LANDING_LOCALE_HEADER } from "@/utils/i18n/landing";
import { toLocale } from "@/utils/i18n/locales";
import { SiteJsonLdLocale } from "@/components/SiteJsonLdLocale";
import { buildSiteJsonLd, SITE_DESCRIPTION } from "@/utils/json-ld";

const aeonikFont = localFont({
  src: "../styles/aeonik-medium.woff",
  variable: "--font-title",
  preload: true,
  display: "swap",
});
const geist = Geist({
  subsets: ["latin"],
  variable: "--font-geist",
  display: "swap",
});

const title = `${BRAND_NAME} | Automate and clean your inbox`;
const description = SITE_DESCRIPTION;

const indexingAllowed = isIndexingAllowed(env.NEXT_PUBLIC_BASE_URL);

export const metadata: Metadata = {
  title,
  description,
  openGraph: {
    title,
    description,
    siteName: BRAND_NAME,
    type: "website",
    url: env.NEXT_PUBLIC_BASE_URL,
  },
  twitter: {
    card: "summary_large_image",
    title,
    description,
    creator: "@inboxzero_ai",
  },
  metadataBase: new URL(env.NEXT_PUBLIC_BASE_URL),
  // issues with robots.txt: https://github.com/vercel/next.js/issues/58615#issuecomment-1852457285
  robots: {
    index: indexingAllowed,
    follow: indexingAllowed,
  },
  // pwa
  applicationName: BRAND_NAME,
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: BRAND_NAME,
    startupImage,
  },
  formatDetection: {
    telephone: false,
  },
  // safe area for iOS PWA
  other: {
    "mobile-web-app-capable": "yes",
    "apple-mobile-web-app-capable": "yes",
    "apple-mobile-web-app-status-bar-style": "white-translucent",
  },
};

export const viewport = {
  themeColor: "#FFF",
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Vercel only serves the /_vercel/* analytics scripts on its own platform;
  // elsewhere they 404 and are blocked by strict MIME checking.
  const isVercel = process.env.VERCEL === "1";
  // /de is rewritten to /l/de below this layout, so the locale arrives as a
  // request header instead of a root param. English pages omit the header.
  const locale = toLocale((await headers()).get(LANDING_LOCALE_HEADER));
  const jsonLd = buildSiteJsonLd(locale);

  return (
    <html lang={locale} className="h-full" suppressHydrationWarning>
      <head>
        <link
          rel="alternate"
          type="text/plain"
          href="/llms.txt"
          title={`${BRAND_NAME} agent resources`}
        />
        <link
          rel="help"
          href="https://docs.getinboxzero.com/essentials/getting-started"
          title="Getting started"
        />
        {env.NEXT_PUBLIC_EXTERNAL_API_ENABLED && (
          <link
            rel="service-desc"
            type="application/vnd.oai.openapi+json;version=3.1"
            href="/openapi.json"
            title={`${BRAND_NAME} API`}
          />
        )}
        {isMcpServerAvailable() && (
          <link
            rel="service-doc"
            href="https://docs.getinboxzero.com/essentials/mcp"
            title="Connect to the mailbox MCP server"
          />
        )}
      </head>
      <body
        className={`h-full ${env.NEXT_PUBLIC_USE_AEONIK_FONT ? aeonikFont.variable : ""} ${geist.variable} font-sans antialiased`}
      >
        <script
          // Marks the Mac Electron shell before paint so traffic-light
          // insets apply without a logo flash. Harmless in the browser.
          // biome-ignore lint/security/noDangerouslySetInnerHtml: static UA check, no user input
          dangerouslySetInnerHTML={{
            __html:
              'if(window.inboxZeroDesktop&&/Mac/i.test(navigator.userAgent))document.documentElement.dataset.macDesktop=""',
          }}
        />
        <script
          id="site-json-ld"
          type="application/ld+json"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON.stringify on controlled object is safe
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(jsonLd),
          }}
        />
        <SiteJsonLdLocale baseUrl={env.NEXT_PUBLIC_BASE_URL} />
        <PostHogProvider>
          <Suspense>
            <PostHogPageview />
          </Suspense>
          <GlobalProviders>
            {children}
            <Toaster />
          </GlobalProviders>
        </PostHogProvider>
        {isVercel && <Analytics />}
        <AxiomWebVitals />
        <UTM />
        {isVercel && <SpeedInsights />}
        <WithCookieConsent>
          {env.NEXT_PUBLIC_DUB_REFER_DOMAIN && (
            <DubAnalytics
              apiHost="/_proxy/dub"
              scriptProps={{ src: "/_proxy/dub/script.js" }}
              domainsConfig={{ refer: env.NEXT_PUBLIC_DUB_REFER_DOMAIN }}
            />
          )}
          {env.NEXT_PUBLIC_GTM_ID ? (
            <GoogleTagManager gtmId={env.NEXT_PUBLIC_GTM_ID} />
          ) : null}
        </WithCookieConsent>
        <CookieConsentBanner />
      </body>
    </html>
  );
}

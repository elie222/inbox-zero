import type {
  Graph,
  Offer,
  Organization,
  SoftwareApplication,
  WebSite,
} from "schema-dts";
import { tiers } from "@/app/(app)/premium/config";
import { env } from "@/env";
import {
  BRAND_ICON_URL,
  BRAND_NAME,
  SUPPORT_EMAIL,
  toAbsoluteUrl,
} from "@/utils/branding";
import { localizeLandingHref } from "@/utils/i18n/landing";
import { DEFAULT_LOCALE, type Locale } from "@/utils/i18n/locales";

export const SITE_DESCRIPTION =
  "Your AI executive assistant to reach inbox zero fast. Automate emails, bulk unsubscribe, block cold emails, and analytics. Open-source";

export function buildSiteJsonLd(locale: Locale): Graph {
  const organizationId = toAbsoluteUrl("/#organization");
  const websiteId = toAbsoluteUrl("/#website");
  const localized = locale !== DEFAULT_LOCALE;
  const language = localized ? { inLanguage: locale } : {};

  const organization: Organization = {
    "@type": "Organization",
    "@id": organizationId,
    name: BRAND_NAME,
    url: env.NEXT_PUBLIC_BASE_URL,
    logo: {
      "@type": "ImageObject",
      url: toAbsoluteUrl(BRAND_ICON_URL),
    },
    sameAs: [
      "https://x.com/inboxzero_ai",
      "https://github.com/elie222/inbox-zero",
    ],
    ...(SUPPORT_EMAIL
      ? {
          contactPoint: {
            "@type": "ContactPoint" as const,
            email: SUPPORT_EMAIL,
            contactType: "customer support",
          },
        }
      : {}),
    address: {
      "@type": "PostalAddress",
      streetAddress: "131 Continental Dr, Suite 305",
      addressLocality: "Newark",
      addressRegion: "DE",
      postalCode: "19713",
      addressCountry: "US",
    },
  };

  const website: WebSite = {
    "@type": "WebSite",
    "@id": websiteId,
    name: BRAND_NAME,
    alternateName: ["InboxZero", "getinboxzero"],
    url: localized
      ? toAbsoluteUrl(localizeLandingHref("/", locale))
      : env.NEXT_PUBLIC_BASE_URL,
    ...language,
    publisher: { "@id": organizationId },
  };

  const softwareApplication: SoftwareApplication = {
    "@type": "SoftwareApplication",
    name: BRAND_NAME,
    description: SITE_DESCRIPTION,
    applicationCategory: "BusinessApplication",
    operatingSystem: "Web",
    url: env.NEXT_PUBLIC_BASE_URL,
    ...language,
    featureList: [
      "AI Email Assistant",
      "Email Automation",
      "Bulk Unsubscribe",
      "Cold Email Blocking",
      "Email Analytics",
      "Newsletter Management",
    ],
    offers: subscriptionOffers(),
    publisher: { "@id": organizationId },
  };

  return {
    "@context": "https://schema.org",
    "@graph": [organization, website, softwareApplication],
  };
}

function subscriptionOffers(): Offer[] {
  return tiers.flatMap((tier) => [
    subscriptionOffer({
      name: tier.name,
      price: tier.price.monthly,
      billingDuration: "P1M",
    }),
    subscriptionOffer({
      name: `${tier.name} annual`,
      price: tier.price.annually * 12,
      billingDuration: "P1Y",
    }),
  ]);
}

function subscriptionOffer({
  name,
  price,
  billingDuration,
}: {
  name: string;
  price: number;
  billingDuration: string;
}): Offer {
  return {
    "@type": "Offer",
    name,
    price: price.toFixed(2),
    priceCurrency: "USD",
    availability: "https://schema.org/InStock",
    priceSpecification: {
      "@type": "UnitPriceSpecification",
      price,
      priceCurrency: "USD",
      billingDuration,
    },
  };
}

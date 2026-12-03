import type { Metadata } from "next";
import { getPricingMetadata } from "@/app/(landing)/pricing/pricing-metadata";
import { PricingPage } from "@/app/(landing)/pricing/PricingPage";

// The root layout reads the landing locale header, which would skip prerender.
// This URL is English and has no request data.
export const dynamic = "force-static";

export const metadata: Metadata = getPricingMetadata("en");

export default function Page() {
  return <PricingPage locale="en" />;
}

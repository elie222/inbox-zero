import type { Metadata } from "next";
import { getHomeMetadata } from "@/app/(landing)/home/home-metadata";
import { HomePage } from "@/app/(landing)/home/HomePage";

// The root layout reads the landing locale header, which would skip prerender.
// This URL is English and has no request data.
export const dynamic = "force-static";

export const metadata: Metadata = getHomeMetadata("en");

export default function NewLanding() {
  return <HomePage locale="en" />;
}

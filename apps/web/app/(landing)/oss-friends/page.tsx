import type { Metadata } from "next";
import Link from "next/link";
import { SectionDescription, TypographyH3 } from "@/components/Typography";
import { Footer } from "@/app/(landing)/home/Footer";
import { FinalCTA } from "@/app/(landing)/home/FinalCTA";
import { CardBasic } from "@/components/ui/card";
import {
  PageHeading,
  Paragraph,
} from "@/components/new-landing/common/Typography";
import { Button } from "@/components/new-landing/common/Button";
import { BlogHeader } from "@/components/layouts/BlogLayout";
import { getBrandTitle } from "@/utils/branding";
import { LinguiClientProvider } from "@/providers/LinguiClientProvider";
import { getLandingMessages, initLandingLingui } from "@/utils/i18n/server";

// The root layout reads the landing locale header, which would skip prerender.
// This URL is English and has no request data.
export const dynamic = "force-static";

export const metadata: Metadata = {
  title: getBrandTitle("Open Source Friends"),
  description: "Some other great Open Source projects to follow",
  alternates: { canonical: "/oss-friends" },
};

type OSSFriend = {
  href: string;
  name: string;
  description: string;
};

export default async function OSSFriendsPage() {
  try {
    const res = await fetch("https://formbricks.com/api/oss-friends");
    const data: { data: OSSFriend[] } = await res.json();

    // The shared landing sections (CTA, footer) are translated components.
    initLandingLingui("en");

    return (
      <LinguiClientProvider locale="en" messages={getLandingMessages("en")}>
        <BlogHeader />

        <div className="mx-auto mt-20 max-w-6xl pb-10">
          <div className="text-center">
            <PageHeading>Open Source Friends</PageHeading>
            <Paragraph className="mt-4">
              Some other great Open Source projects to follow
            </Paragraph>
          </div>
          <div className="mt-20 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {data.data?.map((friend) => (
              <CardBasic key={friend.name}>
                <TypographyH3>
                  <Link href={friend.href}>{friend.name}</Link>
                </TypographyH3>
                <SectionDescription className="mt-4">
                  {friend.description}
                </SectionDescription>
                <div className="mt-4">
                  <Button asChild>
                    <Link href={friend.href} target="_blank">
                      Learn more
                    </Link>
                  </Button>
                </div>
              </CardBasic>
            ))}
          </div>
        </div>

        <FinalCTA />
        <Footer />
      </LinguiClientProvider>
    );
  } catch (error) {
    console.error(error);
    return <div>Error loading OSS Friends</div>;
  }
}

import { t } from "@lingui/core/macro";
import { PageHeader } from "@/components/PageHeader";
import { PageWrapper } from "@/components/PageWrapper";
import { initLingui } from "@/utils/i18n/server";
import { RecentOpensFeed } from "./RecentOpensFeed";

export default async function RecentOpensPage() {
  const i18n = await initLingui();

  return (
    <PageWrapper>
      <PageHeader
        title={t(i18n)`Recent Opens`}
        description={t(
          i18n,
        )`Who opened the emails you sent, most recent first.`}
      />
      <div className="my-4">
        <RecentOpensFeed />
      </div>
    </PageWrapper>
  );
}

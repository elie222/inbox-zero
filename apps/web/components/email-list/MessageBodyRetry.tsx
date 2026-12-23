import { Trans, useLingui } from "@lingui/react/macro";
import type { WorkAdmission } from "@inboxzero/mail-core/engine";
import { Button } from "@/components/ui/button";
import { toastError } from "@/components/Toast";

export type BodyRetry = () => Promise<WorkAdmission> | undefined;

export function MessageBodyRetry({ retry }: { retry: BodyRetry }) {
  const { t } = useLingui();
  return (
    <Button
      variant="ghost"
      size="xs-2"
      onClick={async () => {
        try {
          const result = await retry();
          if (result?.status !== "rejected") return;
        } catch {
          // A disconnected engine can reject the request before admission.
        }
        toastError({ description: t`Unable to download this message` });
      }}
    >
      <Trans>Retry</Trans>
    </Button>
  );
}

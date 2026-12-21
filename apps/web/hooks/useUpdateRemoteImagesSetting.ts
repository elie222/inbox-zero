import { useCallback } from "react";
import { useLingui } from "@lingui/react/macro";
import { toast } from "sonner";
import type { MailSettingsResponse } from "@/app/api/mail/settings/route";
import { useAccountMailSettings } from "@/hooks/useMailSettings";
import { useAccount } from "@/providers/EmailAccountProvider";
import { updateMailPreferencesAction } from "@/utils/actions/mail-split";
import { getActionErrorMessage } from "@/utils/error";
import type { RemoteImagesSetting } from "@/utils/email/remote-images";

/**
 * Saves the image setting of the account whose mail is shown (the scoped
 * account in All Accounts), showing the new value at once. Saves even when
 * the settings have not loaded yet, and reports a failed save.
 */
export function useUpdateRemoteImagesSetting() {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const { mutate } = useAccountMailSettings(emailAccountId || null);

  return useCallback(
    async (remoteImages: RemoteImagesSetting) => {
      const withSetting = (current?: MailSettingsResponse) =>
        current ? { ...current, remoteImages } : current;
      if (!emailAccountId) {
        toast.error(t`Couldn't save that`);
        return;
      }
      try {
        const saved = await mutate(
          async (current) => {
            const result = await updateMailPreferencesAction(emailAccountId, {
              remoteImages,
            });
            if (result?.serverError || result?.validationErrors)
              throw new Error(getActionErrorMessage(result));
            return withSetting(current);
          },
          {
            // Without loaded settings there is nothing to show early.
            optimisticData: (current) =>
              withSetting(current) as MailSettingsResponse,
            revalidate: false,
            rollbackOnError: true,
          },
        );
        // Nothing was loaded to update in place: fetch the saved settings.
        if (!saved) await mutate();
      } catch (error) {
        toast.error(
          error instanceof Error && error.message
            ? error.message
            : t`Couldn't save that`,
        );
      }
    },
    [emailAccountId, mutate, t],
  );
}

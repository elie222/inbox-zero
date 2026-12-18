import { useAccountMailSettings } from "@/hooks/useMailSettings";
import { useOptionalAccount } from "@/providers/EmailAccountProvider";
import type { RemoteImagesSetting } from "@/utils/email/remote-images";

/**
 * The image setting of the account whose mail is shown (the scoped account in
 * All Accounts), or undefined until this session has fetched it, so the
 * reader holds remote images back instead of loading them for an account set
 * to Never. A value saved on another device is never taken from the local
 * cache. Settings that cannot be loaded, and pages without an account, fall
 * back to Always, the default.
 */
export function useRemoteImagesSetting(): RemoteImagesSetting | undefined {
  const emailAccountId = useOptionalAccount()?.emailAccountId || null;
  const { data, error } = useAccountMailSettings(emailAccountId);
  if (!emailAccountId) return "ALWAYS";
  if (data) return data.remoteImages;
  if (error) return "ALWAYS";
  return;
}

import useSWR, { useSWRConfig } from "swr";
import { useCallback } from "react";
import type { BlockedSendersResponse } from "@/app/api/user/blocked-senders/route";

const BLOCKED_SENDERS_URL = "/api/user/blocked-senders";

/** The account's blocked addresses and domains, for the mail screen and Command K. */
export function useBlockedSenders(
  emailAccountId: string | undefined,
  { enabled = true }: { enabled?: boolean } = {},
) {
  return useSWR<BlockedSendersResponse>(
    enabled && emailAccountId ? [BLOCKED_SENDERS_URL, emailAccountId] : null,
    { revalidateOnFocus: false },
  );
}

/** Refreshes every mounted Blocked Senders list for the account. */
export function useRefreshBlockedSenders() {
  const { mutate } = useSWRConfig();
  return useCallback(
    (emailAccountId: string) => mutate([BLOCKED_SENDERS_URL, emailAccountId]),
    [mutate],
  );
}

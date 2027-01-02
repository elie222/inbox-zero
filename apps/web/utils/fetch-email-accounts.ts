import type { GetEmailAccountsResponse } from "@/app/api/user/email-accounts/route";
import { swrFetcher } from "@/providers/swr-fetcher";
import { isCurrentAccountRead } from "./account-read-policy";

export const EMAIL_ACCOUNTS_KEY = "/api/user/email-accounts";

let inflight: Promise<GetEmailAccountsResponse> | null = null;
const listeners = new Set<(data: GetEmailAccountsResponse) => void>();

export function fetchEmailAccounts(): Promise<GetEmailAccountsResponse> {
  if (!inflight) {
    const request = (
      swrFetcher(EMAIL_ACCOUNTS_KEY) as Promise<GetEmailAccountsResponse>
    )
      .then((data) => {
        // A write may have invalidated this request while it was in flight.
        if (isCurrentAccountRead(inflight, request)) {
          for (const listener of listeners) listener(data);
        }
        return data;
      })
      .finally(() => {
        if (isCurrentAccountRead(inflight, request)) inflight = null;
      });
    inflight = request;
  }

  return inflight;
}

export function subscribeEmailAccounts(
  listener: (data: GetEmailAccountsResponse) => void,
) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetEmailAccountsInflight() {
  const interrupted = inflight !== null;
  inflight = null;
  return interrupted;
}

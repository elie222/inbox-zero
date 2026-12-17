"use client";

import useSWR from "swr";
import type { AwaitingReplyResponse } from "@/app/api/user/awaiting-reply/route";

// The tracker marks a sent message once the assistant has read it, so the list
// picks up new ones without a reload while the filter is on.
const REFRESH_INTERVAL_MS = 60_000;

/** The reply tracker's open "awaiting reply" messages, fetched only when needed. */
export function useAwaitingReplyMessages(
  emailAccountId: string,
  enabled: boolean,
) {
  return useSWR<AwaitingReplyResponse>(
    enabled ? ["/api/user/awaiting-reply", emailAccountId] : null,
    { refreshInterval: REFRESH_INTERVAL_MS },
  );
}

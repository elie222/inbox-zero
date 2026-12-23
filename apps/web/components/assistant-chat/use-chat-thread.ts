import useSWR from "swr";
import type { ThreadResponse } from "@/app/api/threads/[id]/route";
import { useAccount } from "@/providers/EmailAccountProvider";

// Search can return conversations outside the locally synced mailbox.
export function useChatThread({ id }: { id: string }) {
  const { emailAccountId } = useAccount();
  return useSWR<
    ThreadResponse,
    Error & { info?: { error?: string }; status?: number }
  >([`/api/threads/${encodeURIComponent(id)}?complete=true`, emailAccountId], {
    revalidateOnFocus: false,
  });
}

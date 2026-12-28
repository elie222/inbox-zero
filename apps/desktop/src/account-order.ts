import {
  type AccountOrder,
  type AccountOrderConfirmation,
  afterAccountOrderRead,
  shouldStartAccountOrderRead,
} from "./account-order-policy";

// A save can finish during a read. Queue at most one more read after it,
// so the last broadcast reflects every completed save.
export function createAccountOrderRefresh(
  fetchAccounts: (signal: AbortSignal) => Promise<Response>,
  publish: (confirmation: AccountOrderConfirmation) => void,
  onStart?: (readId: number) => void,
) {
  let nextReadAt = 0;
  let lastReadId = 0;
  let tail = Promise.resolve(false);
  let queued: Promise<boolean> | undefined;
  let fallback: AccountOrder | undefined;
  return function refresh(): Promise<boolean> {
    if (queued) return queued;
    queued = tail
      .then(async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          // All windows share the cooldown, including the single retry.
          const wait = nextReadAt - performance.now();
          if (wait > 0)
            await new Promise<void>((resolve) => setTimeout(resolve, wait));
          const retrying = attempt === 1;
          if (!shouldStartAccountOrderRead(retrying, !!queued)) return true;
          queued = undefined;
          nextReadAt = performance.now() + 1000;
          const order = await readOrder(
            fetchAccounts,
            ++lastReadId,
            onStart,
          ).catch(() => null);
          const action = afterAccountOrderRead({
            order,
            fallback,
            retrying,
            queued: !!queued,
          });
          if (action.kind === "retry") continue;
          if (action.kind === "yield") {
            fallback = action.fallback;
            return true;
          }
          fallback = undefined;
          publish(action.confirmation);
          return true;
        }
        return false;
      })
      .catch(() => false);
    tail = queued;
    return queued;
  };
}

async function readOrder(
  fetchAccounts: (signal: AbortSignal) => Promise<Response>,
  readId: number,
  onStart?: (readId: number) => void,
) {
  const signal = AbortSignal.timeout(10_000);
  onStart?.(readId);
  const response = await fetchAccounts(signal);
  if (!response.ok) return null;
  const { emailAccounts } = await response.json();
  if (!Array.isArray(emailAccounts)) return null;
  const ids = emailAccounts.map((account) => account?.id);
  if (
    !ids.every((id) => typeof id === "string") ||
    new Set(ids).size !== ids.length
  )
    return null;
  return { ids, readId };
}

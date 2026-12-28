type Order = { ids: string[]; startedAt: number };
type Confirmation =
  | (Order & { retryLocally: boolean })
  | { ids: null; retryLocally: true };

// A save can finish during a read. Queue at most one more read after it,
// so the last broadcast reflects every completed save.
export function createAccountOrderRefresh(
  fetchAccounts: (signal: AbortSignal) => Promise<Response>,
  publish: (confirmation: Confirmation) => void,
) {
  let nextReadAt = 0;
  let tail = Promise.resolve(false);
  let queued: Promise<boolean> | undefined;
  let fallback: Order | undefined;
  return function refresh(): Promise<boolean> {
    if (queued) return queued;
    queued = tail
      .then(async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          // All windows share the cooldown, including the single retry.
          const wait = nextReadAt - performance.now();
          if (wait > 0)
            await new Promise<void>((resolve) => setTimeout(resolve, wait));
          if (attempt === 0) queued = undefined;
          else if (queued) return true;
          nextReadAt = performance.now() + 1000;
          const order = await readOrder(fetchAccounts).catch(() => null);
          if (order) fallback = order;
          if (queued) return true;
          if (order || attempt === 1) {
            // A skipped success can help offline peers, but cannot confirm a
            // later save. Ask each window to revalidate if both reads failed.
            const latest = fallback;
            fallback = undefined;
            publish(
              latest
                ? { ...latest, retryLocally: !order }
                : { ids: null, retryLocally: true },
            );
            return true;
          }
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
) {
  const startedAt = Date.now();
  const response = await fetchAccounts(AbortSignal.timeout(10_000));
  if (!response.ok) return null;
  const { emailAccounts } = await response.json();
  if (!Array.isArray(emailAccounts)) return null;
  const ids = emailAccounts.map((account) => account?.id);
  if (
    !ids.every((id) => typeof id === "string") ||
    new Set(ids).size !== ids.length
  )
    return null;
  return { ids, startedAt };
}

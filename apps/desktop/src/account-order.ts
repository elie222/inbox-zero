// A save can finish during a read. Queue at most one more read after it,
// so the last broadcast reflects every completed save.
export function createAccountOrderRefresh(
  fetchAccounts: (signal: AbortSignal) => Promise<Response>,
  publish: (ids: string[]) => void,
) {
  let tail = Promise.resolve(false);
  let queued: Promise<boolean> | undefined;
  return function refresh(): Promise<boolean> {
    if (queued) return queued;
    queued = tail
      .then(async () => {
        queued = undefined;
        const response = await fetchAccounts(AbortSignal.timeout(10_000));
        if (!response.ok) return false;
        const { emailAccounts } = await response.json();
        if (!Array.isArray(emailAccounts)) return false;
        const ids = emailAccounts.map((account) => account?.id);
        if (
          !ids.every((id) => typeof id === "string") ||
          new Set(ids).size !== ids.length
        )
          return false;
        if (!queued) publish(ids);
        return true;
      })
      .catch(() => false);
    tail = queued;
    return queued;
  };
}

export function getMailAccountUrl(accountId: string, search: string) {
  const params = new URLSearchParams(search);
  const hasAccountScopedFilter =
    params.has("labelId") || params.has("folderId");
  params.delete("accountScope");
  params.delete("split");
  params.delete("thread-id");
  params.delete("thread-account-id");
  params.delete("side-panel-thread-id");
  // Setup state is per account, so the next account decides whether it shows.
  params.delete("setup");
  // A chat belongs to one account, so it cannot follow the user to another.
  params.delete("chatId");
  params.delete("labelId");
  params.delete("folderId");
  if (hasAccountScopedFilter) params.delete("type");
  const query = params.toString();
  return `/${accountId}/mail${query ? `?${query}` : ""}`;
}

/**
 * The view a desktop tab carries over from another account. A view without a
 * filter clears the one the reused inbox had.
 */
export function parseInboxView(search: string) {
  const params = new URLSearchParams(search);
  return {
    type: params.get("type"),
    q: params.get("q"),
    split: params.get("split"),
    filter: params.get("filter"),
  };
}

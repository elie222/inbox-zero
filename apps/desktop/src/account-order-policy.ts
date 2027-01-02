export type AccountOrder = { ids: string[]; readId: number };
export type AccountOrderConfirmation =
  | (AccountOrder & { retryLocally: boolean })
  | { ids: null; retryLocally: true };

export function shouldStartAccountOrderRead(
  retrying: boolean,
  queued: boolean,
) {
  return !retrying || !queued;
}

export function afterAccountOrderRead(input: {
  order: AccountOrder | null;
  fallback: AccountOrder | undefined;
  queued: boolean;
  retrying: boolean;
}):
  | { kind: "yield"; fallback: AccountOrder | undefined }
  | { kind: "retry" }
  | { kind: "publish"; confirmation: AccountOrderConfirmation } {
  if (input.queued)
    return { kind: "yield", fallback: input.order ?? input.fallback };
  if (!input.order && !input.retrying) return { kind: "retry" };

  // A skipped read can help offline peers but cannot confirm a later save.
  const latest = input.order ?? input.fallback;
  return {
    kind: "publish",
    confirmation: latest
      ? { ...latest, retryLocally: !input.order }
      : { ids: null, retryLocally: true },
  };
}

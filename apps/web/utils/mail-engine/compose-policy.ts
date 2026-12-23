export type ComposeAction = "send" | "discard" | "popOut";

export function claimComposeAction(
  current: ComposeAction | null,
  next: ComposeAction,
) {
  return current === null ? next : null;
}

export function canRetryUndo(
  ownsOffer: boolean,
  now: number,
  holdUntil: number,
) {
  return ownsOffer && now < holdUntil;
}

export function newestAvailableCopy(copies: string[], available: Set<string>) {
  return copies.findLast((id) => available.has(id));
}

// An inherited write still belongs to the session after the editor unmounts.
export function closeDraftSession(
  running: boolean,
  saving: boolean,
  saved: boolean,
) {
  if (!running) return "release";
  if (saving) return "wait";
  return saved ? "release" : "flush";
}

export function draftDownloadInvalidated(
  messageId: string,
  copies: string[],
  available: Set<string>,
  suppressed: boolean,
) {
  if (suppressed) return true;
  const newest = newestAvailableCopy(copies, available);
  return (
    newest !== undefined && copies.indexOf(newest) > copies.indexOf(messageId)
  );
}

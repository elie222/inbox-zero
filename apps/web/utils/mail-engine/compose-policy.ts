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

// A save may commit while a new editor is already queued on the cleared
// revision. Keep the engine acknowledgement without moving that editor forward.
export function afterUndoSave(
  result: "saved" | "matching" | "conflict" | "rejected" | undefined,
  sameDraft: boolean,
  sameClient: boolean,
  claimed: boolean,
) {
  if (!sameDraft || result === "conflict") return "ignore";
  if (result === "matching" && claimed) return "ignore";
  if (result !== "saved" && !sameClient) return "ignore";
  return claimed ? "yield" : "restore";
}

export function keepDraftBackup(
  currentTime: number,
  editTime: number,
  recovery: boolean,
  sameEdit: boolean,
) {
  if (currentTime !== editTime) return editTime > currentTime;
  return !recovery || sameEdit;
}

export type BackupResolution = "saved" | "rejected";

// A committed save supersedes older page-exit backups; a rejected (stale)
// write may only retire its own exact edit.
export function shouldForgetKeptBackup(
  keptEditId: string,
  keptUpdatedAt: number,
  editId: string,
  updatedAt: number,
  resolution: BackupResolution,
) {
  if (keptEditId === editId) return true;
  return resolution === "saved" && keptUpdatedAt < updatedAt;
}

export function selectBackupToPersist<
  T extends { writerId: string; editId: string; updatedAt: number },
>(edits: readonly T[], acceptedWriterId: string | null): T | undefined {
  if (acceptedWriterId !== null) {
    const accepted = edits.find((edit) => edit.writerId === acceptedWriterId);
    if (accepted) return accepted;
  }
  let newest: T | undefined;
  for (const edit of edits) {
    if (!newest || edit.updatedAt > newest.updatedAt) newest = edit;
  }
  return newest;
}

// The server keeps at most 50 IDs. The opened message can still be visible
// after reload even when Gmail has rotated it through many autosaves.
export function draftMessageIdsForDelivery(ids: string[], openedId?: string) {
  const recent = ids.slice(-50);
  if (!openedId || recent.includes(openedId)) return recent;
  return [openedId, ...recent.slice(-49)];
}

export function reconcileUndoSave(
  sameSnapshot: boolean,
  sameWrite: boolean,
  expectedRevision: number | null,
  storedRevision: number,
): "saved" | "matching" | "conflict" | undefined {
  if (sameSnapshot) {
    if (sameWrite && storedRevision === (expectedRevision ?? 0) + 1)
      return "saved";
    return "matching";
  }
  return storedRevision !== expectedRevision ? "conflict" : undefined;
}

// A reply slot can be reused while the previous send waits for autosave.
export function lateDraftCopiesToHide(
  requestId: string,
  saved:
    | { requestId?: string; providerDraftMessageIds?: string[] }
    | null
    | undefined,
  restored: boolean,
  hidden: string[],
) {
  if (restored || saved?.requestId !== requestId) return [];
  return (saved.providerDraftMessageIds ?? []).filter(
    (id) => !hidden.includes(id),
  );
}

export function replyEditRetry(
  storedTime: number,
  editTime: number,
  sameWriter: boolean,
  source: "live" | "backup",
) {
  if (editTime > storedTime || (editTime === storedTime && sameWriter))
    return sameWriter && source === "live" ? "incoming" : "merge";
  return "refuse";
}

export function confirmedClear(
  empty: boolean,
  expected: number,
  stored: number,
) {
  return empty && stored === expected + 1;
}

export function invalidateDiscardedSlot(sameEntry: boolean, empty: boolean) {
  return sameEntry && empty;
}

export function replySaveConflict(attempt: number, missing: boolean) {
  if (attempt >= 2) return "refuse";
  return missing ? "create" : "compare";
}

export function afterClearFailure(
  sameEntry: boolean,
  sameAccount: boolean,
  uncertain: boolean,
  sent: boolean,
) {
  if (sent || !sameEntry || !sameAccount) return "ignore";
  return uncertain ? "reload" : "restore";
}

export function canResumeReplyWriter(
  sameSnapshot: boolean,
  sameRevision: boolean,
  owner: string | undefined,
  writer: string,
) {
  return sameSnapshot && (owner ? owner === writer : sameRevision);
}

export function retrySentClear(
  sameRequest: boolean,
  sentRevision: number,
  currentRevision: number,
) {
  return sameRequest && sentRevision === currentRevision;
}

export function afterSentClearRetry(status: "saved" | "conflict" | "rejected") {
  if (status === "conflict") return "reload";
  return status === "saved" ? "done" : "pending";
}

export function shouldClearAfterDelivery(
  status: "held" | "sent" | "queued" | "uncertain" | "failed" | "cancelled",
) {
  return status === "sent" || status === "queued" || status === "uncertain";
}

export function ownsClearedReply(empty: boolean, sameClear: boolean) {
  return empty && sameClear;
}

export function deferredCleanupAction(status: string | undefined) {
  if (status === "succeeded") return "clear";
  if (
    status === "cancelled" ||
    status === "failed" ||
    status === "needs_attention"
  )
    return "restore";
  return "wait";
}

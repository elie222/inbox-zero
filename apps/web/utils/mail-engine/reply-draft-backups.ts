import {
  type BackupResolution,
  keepDraftBackup,
  selectBackupToPersist,
  shouldForgetKeptBackup,
} from "@/utils/mail-engine/compose-policy";
import type {
  ReplyDraftContent,
  ReplyDraftIdentity,
} from "@/utils/mail-engine/reply-drafts";

export const SENT_CLEAR_PREFIX = "inbox-zero:sent-clear:";
export const UNSAVED_DRAFT_KEY_PREFIX = "inbox-zero:unsaved-reply-draft:";

export type UnsavedReplyDraft = {
  identity: ReplyDraftIdentity;
  content: ReplyDraftContent;
  updatedAt: number;
  recoveryRevision?: number | null;
  recoveryClearId?: string;
  writerId: string;
  editId: string;
};

export type KeptReplyDraft = UnsavedReplyDraft & {
  /** The engine revision this edit was made on; null when it had none. */
  engineRevision: number | null;
};

type PendingBackupEntry = {
  edit: UnsavedReplyDraft;
  state: "queued" | "retained";
};

type BackupSlot = {
  acceptedWriterId: string | null;
  edits: Map<string, PendingBackupEntry>;
};

const backupSlots = new Map<string, BackupSlot>();

export function stagePendingBackup(key: string, edit: UnsavedReplyDraft) {
  let slot = backupSlots.get(key);
  if (!slot) {
    slot = { acceptedWriterId: null, edits: new Map() };
    backupSlots.set(key, slot);
  }
  slot.edits.set(edit.writerId, { edit, state: "queued" });
}

export function acceptPendingBackup(key: string, writerId: string) {
  const slot = backupSlots.get(key);
  if (!slot) return;
  for (const [otherWriterId, entry] of [...slot.edits]) {
    if (otherWriterId !== writerId && entry.state === "retained") {
      slot.edits.delete(otherWriterId);
      if (slot.acceptedWriterId === otherWriterId) slot.acceptedWriterId = null;
    }
  }
  if (slot.edits.has(writerId)) slot.acceptedWriterId = writerId;
  if (slot.edits.size === 0) backupSlots.delete(key);
}

export function retainPendingBackup(key: string, edit: UnsavedReplyDraft) {
  const slot = backupSlots.get(key);
  const entry = slot?.edits.get(edit.writerId);
  if (entry?.edit === edit) entry.state = "retained";
}

export function resolvePendingBackup(
  key: string,
  edit: UnsavedReplyDraft,
  resolution: BackupResolution,
) {
  const slot = backupSlots.get(key);
  if (slot && slot.edits.get(edit.writerId)?.edit === edit) {
    slot.edits.delete(edit.writerId);
    if (slot.acceptedWriterId === edit.writerId) slot.acceptedWriterId = null;
    if (slot.edits.size === 0) backupSlots.delete(key);
  }
  const kept = readKeptReplyDraft(`${UNSAVED_DRAFT_KEY_PREFIX}${key}`);
  if (
    kept &&
    shouldForgetKeptBackup(
      kept.editId,
      kept.updatedAt,
      edit.editId,
      edit.updatedAt,
      resolution,
    )
  ) {
    forgetKeptReplyDraft(key, kept.editId);
  }
}

export function discardPendingWriterBackup(key: string, writerId: string) {
  const slot = backupSlots.get(key);
  const pending = slot?.edits.get(writerId)?.edit;
  if (slot && pending) {
    slot.edits.delete(writerId);
    if (slot.acceptedWriterId === writerId) slot.acceptedWriterId = null;
    if (slot.edits.size === 0) backupSlots.delete(key);
  }
  // Pagehide may have kept an earlier edit from this same composer.
  const kept = readKeptReplyDraft(`${UNSAVED_DRAFT_KEY_PREFIX}${key}`);
  if (kept?.writerId === writerId) forgetKeptReplyDraft(key, kept.editId);
  return pending;
}

export function restorePendingBackup(
  key: string,
  edit: UnsavedReplyDraft,
  resolveContent: (edit: UnsavedReplyDraft) => ReplyDraftContent,
  engineRevision: number | null,
) {
  let slot = backupSlots.get(key);
  if (slot?.edits.has(edit.writerId)) return;
  if (!slot) {
    slot = { acceptedWriterId: null, edits: new Map() };
    backupSlots.set(key, slot);
  }
  slot.edits.set(edit.writerId, { edit, state: "retained" });
  slot.acceptedWriterId = edit.writerId;
  keepUnsavedReplyDraft(key, edit, resolveContent(edit), engineRevision);
}

export function hasPendingBackup(key: string) {
  return (backupSlots.get(key)?.edits.size ?? 0) > 0;
}

export function hasPendingBackupForWriter(key: string, writerId: string) {
  return backupSlots.get(key)?.edits.has(writerId) ?? false;
}

export function findPendingBackupByContent(
  key: string,
  content: ReplyDraftContent,
) {
  const slot = backupSlots.get(key);
  if (!slot) return;
  for (const { edit } of slot.edits.values()) {
    if (edit.content === content) return edit;
  }
  return;
}

export function clearPendingBackupByEditId(key: string, editId: string) {
  const slot = backupSlots.get(key);
  if (!slot) return;
  for (const [writerId, { edit }] of slot.edits) {
    if (edit.editId === editId) {
      slot.edits.delete(writerId);
      if (slot.acceptedWriterId === writerId) slot.acceptedWriterId = null;
      if (slot.edits.size === 0) backupSlots.delete(key);
      return;
    }
  }
}

export function flushPendingBackupsToStorage(
  persist: (key: string, edit: UnsavedReplyDraft) => void,
) {
  for (const [key, slot] of backupSlots) {
    const chosen = selectBackupToPersist(
      [...slot.edits.values()].map((entry) => entry.edit),
      slot.acceptedWriterId,
    );
    if (chosen) persist(key, chosen);
  }
}

export function keepUnsavedReplyDraft(
  key: string,
  unsaved: UnsavedReplyDraft,
  content: ReplyDraftContent,
  engineRevision: number | null,
) {
  const storageKey = `${UNSAVED_DRAFT_KEY_PREFIX}${key}`;
  // Undo uses the original edit time so a late confirmation cannot
  // displace text typed in another tab while the send was pending.
  const existing = readKeptReplyDraft(storageKey);
  if (
    existing &&
    !keepDraftBackup(
      existing.updatedAt,
      unsaved.updatedAt,
      unsaved.recoveryRevision !== undefined,
      existing.editId === unsaved.editId,
    )
  )
    return;
  const kept: KeptReplyDraft = {
    ...unsaved,
    content,
    engineRevision,
  };
  try {
    localStorage.setItem(storageKey, JSON.stringify(kept));
  } catch {}
}

export function readKeptReplyDrafts() {
  const kept: KeptReplyDraft[] = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(UNSAVED_DRAFT_KEY_PREFIX)) continue;
      const draft = readKeptReplyDraft(key);
      if (draft) kept.push(draft);
    }
  } catch {}
  return kept;
}

export function readKeptReplyDraft(storageKey: string) {
  try {
    const parsed = JSON.parse(
      localStorage.getItem(storageKey) ?? "null",
    ) as KeptReplyDraft | null;
    if (
      typeof parsed?.identity?.emailAccountId === "string" &&
      typeof parsed.identity.threadId === "string" &&
      typeof parsed.identity.messageId === "string" &&
      typeof parsed.updatedAt === "number" &&
      typeof parsed.editId === "string" &&
      parsed.content?.draft &&
      parsed.content.values &&
      (parsed.engineRevision === null ||
        typeof parsed.engineRevision === "number")
    )
      return parsed;
  } catch {}
}

export function forgetKeptReplyDraft(key: string, editId: string) {
  const storageKey = `${UNSAVED_DRAFT_KEY_PREFIX}${key}`;
  if (readKeptReplyDraft(storageKey)?.editId !== editId) return;
  try {
    localStorage.removeItem(storageKey);
  } catch {}
}

export function forgetAllPendingBackups(emailAccountId?: string) {
  for (const [key, slot] of backupSlots) {
    for (const [writerId, { edit }] of slot.edits) {
      if (!emailAccountId || edit.identity.emailAccountId === emailAccountId) {
        slot.edits.delete(writerId);
        if (slot.acceptedWriterId === writerId) slot.acceptedWriterId = null;
      }
    }
    if (slot.edits.size === 0) backupSlots.delete(key);
  }
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(SENT_CLEAR_PREFIX)) {
        if (
          !emailAccountId ||
          key.startsWith(
            `${SENT_CLEAR_PREFIX}[${JSON.stringify(emailAccountId)},`,
          )
        )
          localStorage.removeItem(key);
        continue;
      }
      if (!key?.startsWith(UNSAVED_DRAFT_KEY_PREFIX)) continue;
      const kept = readKeptReplyDraft(key);
      // Unreadable copies go too; there's nothing left to recover from them.
      if (
        !emailAccountId ||
        !kept ||
        kept.identity.emailAccountId === emailAccountId
      )
        localStorage.removeItem(key);
    }
  } catch {}
}

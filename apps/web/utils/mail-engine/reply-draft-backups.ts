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
const UNSAVED_DRAFT_KEY_PREFIX = "inbox-zero:unsaved-reply-draft:";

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
  for (const [otherWriterId, entry] of slot.edits) {
    if (otherWriterId !== writerId && entry.state === "retained") {
      removeSlotEdit(key, slot, otherWriterId);
    }
  }
  if (slot.edits.has(writerId)) slot.acceptedWriterId = writerId;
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
    removeSlotEdit(key, slot, edit.writerId);
  }
  const storageKey = `${UNSAVED_DRAFT_KEY_PREFIX}${key}`;
  const kept = readKeptReplyDraftByStorageKey(storageKey);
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
    removeKeptReplyDraftKey(storageKey);
  }
}

export function discardPendingWriterBackup(key: string, writerId: string) {
  const slot = backupSlots.get(key);
  const pending = slot?.edits.get(writerId)?.edit;
  if (slot && pending) {
    removeSlotEdit(key, slot, writerId);
  }
  const storageKey = `${UNSAVED_DRAFT_KEY_PREFIX}${key}`;
  const kept = readKeptReplyDraftByStorageKey(storageKey);
  if (kept?.writerId === writerId) removeKeptReplyDraftKey(storageKey);
  return pending;
}

export function restorePendingBackup(
  key: string,
  edit: UnsavedReplyDraft,
  persist: (key: string, edit: UnsavedReplyDraft) => void,
) {
  let slot = backupSlots.get(key);
  if (slot?.edits.has(edit.writerId)) return;
  if (!slot) {
    slot = { acceptedWriterId: null, edits: new Map() };
    backupSlots.set(key, slot);
  }
  slot.edits.set(edit.writerId, { edit, state: "retained" });
  slot.acceptedWriterId = edit.writerId;
  persist(key, edit);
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
      removeSlotEdit(key, slot, writerId);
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
  const existing = readKeptReplyDraftByStorageKey(storageKey);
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
      const draft = readKeptReplyDraftByStorageKey(key);
      if (draft) kept.push(draft);
    }
  } catch {}
  return kept;
}

export function readKeptReplyDraft(key: string) {
  return readKeptReplyDraftByStorageKey(`${UNSAVED_DRAFT_KEY_PREFIX}${key}`);
}

export function forgetKeptReplyDraft(key: string, editId: string) {
  const storageKey = `${UNSAVED_DRAFT_KEY_PREFIX}${key}`;
  if (readKeptReplyDraftByStorageKey(storageKey)?.editId !== editId) return;
  removeKeptReplyDraftKey(storageKey);
}

export function forgetAllPendingBackups(emailAccountId?: string) {
  for (const [key, slot] of backupSlots) {
    for (const [writerId, { edit }] of slot.edits) {
      if (!emailAccountId || edit.identity.emailAccountId === emailAccountId) {
        removeSlotEdit(key, slot, writerId);
      }
    }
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
      if (!emailAccountId) {
        localStorage.removeItem(key);
        continue;
      }
      const kept = readKeptReplyDraftByStorageKey(key);
      if (!kept || kept.identity.emailAccountId === emailAccountId)
        localStorage.removeItem(key);
    }
  } catch {}
}

function removeSlotEdit(key: string, slot: BackupSlot, writerId: string) {
  slot.edits.delete(writerId);
  if (slot.acceptedWriterId === writerId) slot.acceptedWriterId = null;
  if (slot.edits.size === 0) backupSlots.delete(key);
}

function readKeptReplyDraftByStorageKey(storageKey: string) {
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

function removeKeptReplyDraftKey(storageKey: string) {
  try {
    localStorage.removeItem(storageKey);
  } catch {}
}

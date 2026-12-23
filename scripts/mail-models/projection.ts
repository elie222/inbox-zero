import {
  deriveEffectiveMessage,
  type PendingEffect,
} from "../../packages/mail-core/src/effective-state.ts";

// A sync can replace the confirmed row while a local operation is offline.
// Keep message ids equal across accounts to exercise the composite key.
export function project(
  inbox: boolean,
  archived: boolean,
  restored: boolean,
  foreign: boolean,
) {
  const pending: PendingEffect[] = [];
  const target = { accountId: "a", messageId: "m" };
  if (archived)
    pending.push({
      operationId: "archive",
      change: { kind: "archive" },
      targets: [target],
    });
  if (restored)
    pending.push({
      operationId: "restore",
      change: { kind: "unarchive" },
      targets: [target],
    });
  if (foreign)
    pending.push({
      operationId: "other",
      change: { kind: "archive" },
      targets: [{ ...target, accountId: "b" }],
    });
  const result = deriveEffectiveMessage(
    {
      ...target,
      conversationId: "c",
      version: null,
      deleted: false,
      roles: inbox ? ["inbox"] : [],
      subject: "",
      preview: "",
      from: "",
      to: [],
      cc: [],
      receivedAtMs: 0,
      read: false,
      starred: false,
      folderId: null,
      labelIds: [],
      categoryIds: [],
      hasAttachments: false,
    },
    pending,
  );
  return {
    visible: result.roles.includes("inbox"),
    pending: result.pendingOperationIds.length,
  };
}

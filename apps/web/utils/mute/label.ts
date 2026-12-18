// Shared by the mail screen and the server, so it imports nothing server-only.
//
// A muted conversation carries the provider label "Inbox Zero/Muted" (Gmail: a
// user label, Outlook: a category), created the first time something is muted.
// Gmail refuses a user label named plain "Muted" ("Invalid label name": the
// name belongs to its own mute), so the label sits under the app's parent
// label like "Inbox Zero/Reminder".
// Gmail's own mute (the MUTED system label) cannot be set or read through the
// Gmail API, so a muted conversation here is not muted in Gmail's own apps,
// and Gmail's phone app can still notify for a reply before the server files
// it away.

export const MUTED_LABEL_NAME = "Inbox Zero/Muted";

type LabelLike = { id: string; name: string };

export function isMutedLabel(label: { name?: string | null }) {
  return label.name?.trim().toLowerCase() === MUTED_LABEL_NAME.toLowerCase();
}

/** The id of the account's Muted label among `labels`, if it exists yet. */
export function findMutedLabelId(
  labels: Iterable<LabelLike> | Record<string, LabelLike> | null | undefined,
): string | null {
  if (!labels) return null;
  const list: Iterable<LabelLike> =
    Symbol.iterator in labels
      ? (labels as Iterable<LabelLike>)
      : Object.values(labels as Record<string, LabelLike>);
  for (const label of list) if (isMutedLabel(label)) return label.id;
  return null;
}

/** A conversation is muted when any of its messages carries the Muted label. */
export function isThreadMuted(
  messages: readonly { labelIds?: string[] | null }[],
  mutedLabelId: string | null | undefined,
) {
  if (!mutedLabelId) return false;
  return messages.some((message) => message.labelIds?.includes(mutedLabelId));
}

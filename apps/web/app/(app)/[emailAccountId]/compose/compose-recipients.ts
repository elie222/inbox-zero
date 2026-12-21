import {
  extractEmailAddress,
  isValidEmail,
  splitRecipientList,
} from "@/utils/email";
import { mergeAndDedupeRecipients } from "@/utils/email/reply-all";

export type ComposeRecipientField = "to" | "cc" | "bcc";

export function resolveComposeRecipientFields({
  selectedRecipients,
  pendingRecipients,
}: {
  selectedRecipients: Record<ComposeRecipientField, string | undefined>;
  pendingRecipients: Record<ComposeRecipientField, string>;
}) {
  const resolveField = (field: ComposeRecipientField) =>
    resolveComposeRecipients({
      selectedRecipients: selectedRecipients[field],
      pendingRecipient: pendingRecipients[field],
    });

  return {
    to: resolveField("to"),
    cc: resolveField("cc") || undefined,
    bcc: resolveField("bcc") || undefined,
  };
}

// Returns null when the change should be ignored (e.g. the pending search
// query is not a valid email yet). An empty array means the sole recipient
// was deselected, so it resolves to an empty selection rather than a no-op.
export function resolveRecipientSelection(values: string[]): string | null {
  if (values.length === 0) return "";
  const lastValue = values.at(-1);
  if (!lastValue || !isValidEmail(lastValue)) return null;
  return values.join(",");
}

export function resolveComposeRecipients({
  selectedRecipients,
  pendingRecipient,
}: {
  selectedRecipients: string | undefined;
  pendingRecipient: string;
}) {
  const selected = splitRecipientList(selectedRecipients ?? "");
  const pending = pendingRecipient.trim();

  if (!isValidComposeRecipientList(pending)) return selected.join(",");

  return mergeAndDedupeRecipients(selected, pending).join(",");
}

export function isValidComposeRecipientList(value: string) {
  const recipients = splitRecipientList(value);
  return (
    recipients.length > 0 &&
    recipients.every((recipient) =>
      isValidEmail(extractEmailAddress(recipient)),
    )
  );
}

export function recipientAddress(recipient: string) {
  return extractEmailAddress(recipient).toLowerCase();
}

/**
 * Applies a change of a reply's default recipients (Reply, then Reply all) to
 * the open form: people the new default adds or drops are added or dropped,
 * and anyone the user added or removed by hand stays as they left it.
 * removedByUser holds the addresses the user took out under an earlier
 * default, so switching back and forth does not bring them back.
 * addedByUser holds the ones the user added while a default left them out,
 * so a later default that drops them does not take them away.
 * blindCopied holds the addresses in Bcc: the user chose to hide them, so a
 * new default never adds them where everyone can see them.
 */
export function rebaseRecipients({
  current,
  previousDefault,
  nextDefault,
  removedByUser,
  addedByUser,
  blindCopied,
}: {
  current: string | undefined;
  previousDefault: string | undefined;
  nextDefault: string | undefined;
  removedByUser?: ReadonlySet<string>;
  addedByUser?: ReadonlySet<string>;
  blindCopied?: ReadonlySet<string>;
}) {
  const addressOf = recipientAddress;
  const previous = new Set(
    splitRecipientList(previousDefault ?? "").map(addressOf),
  );
  const next = splitRecipientList(nextDefault ?? "");
  const nextAddresses = new Set(next.map(addressOf));
  const kept = splitRecipientList(current ?? "").filter((recipient) => {
    const address = addressOf(recipient);
    return (
      !previous.has(address) ||
      nextAddresses.has(address) ||
      Boolean(addedByUser?.has(address))
    );
  });
  const keptAddresses = new Set(kept.map(addressOf));
  const added = next.filter((recipient) => {
    const address = addressOf(recipient);
    return (
      !previous.has(address) &&
      !keptAddresses.has(address) &&
      !removedByUser?.has(address) &&
      !blindCopied?.has(address)
    );
  });
  return [...kept, ...added].join(",");
}

/**
 * A recipient field whose typed text is not yet a valid address list. Moving
 * recipients around would otherwise drop that text, and every address in it.
 */
export function findUnfinishedRecipientField(
  pendingRecipients: Record<ComposeRecipientField, string>,
): ComposeRecipientField | undefined {
  return (["to", "cc", "bcc"] as const).find((field) => {
    const pending = pendingRecipients[field].trim();
    return pending !== "" && !isValidComposeRecipientList(pending);
  });
}

/**
 * Move to Bcc, for an introduction: the To recipients leave for Bcc and the
 * Cc recipients move up to To. Anyone also in To or already in Bcc stays
 * only in Bcc, so the move never leaves a hidden recipient visible.
 */
export function moveRecipientsToBcc({
  to,
  cc,
  bcc,
}: {
  to: string;
  cc: string | undefined;
  bcc: string | undefined;
}) {
  const nextBcc = mergeAndDedupeRecipients(splitRecipientList(bcc ?? ""), to);
  const hidden = new Set(nextBcc.map(recipientAddress));
  const nextTo = mergeAndDedupeRecipients([], cc).filter(
    (recipient) => !hidden.has(recipientAddress(recipient)),
  );
  return { to: nextTo.join(","), cc: "", bcc: nextBcc.join(",") };
}

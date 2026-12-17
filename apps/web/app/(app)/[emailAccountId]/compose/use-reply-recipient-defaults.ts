import { useEffect, useRef } from "react";
import { splitRecipientList } from "@/utils/email";
import { rebaseRecipients, recipientAddress } from "./compose-recipients";

type RecipientDefaults = { to?: string; cc?: string };

/**
 * Switching an open reply to Reply all (or back) changes who it goes to. The
 * form keeps the user's edits and gains or drops only those people.
 */
export function useReplyRecipientDefaults({
  to,
  cc,
  getValues,
  setValue,
}: RecipientDefaults & {
  getValues: (field: "to" | "cc") => string | undefined;
  setValue: (
    field: "to" | "cc",
    value: string,
    options: { shouldDirty: boolean },
  ) => void;
}) {
  const previousDefaults = useRef<RecipientDefaults>({ to, cc });
  // People the user took out of a default, kept across Reply / Reply all
  // switches until they add them back by hand.
  const removedByUser = useRef({
    to: new Set<string>(),
    cc: new Set<string>(),
  });
  useEffect(() => {
    const previous = previousDefaults.current;
    const next = { to, cc };
    previousDefaults.current = next;
    for (const field of ["to", "cc"] as const) {
      if (previous[field] === next[field]) continue;
      const current = getValues(field);
      const currentAddresses = new Set(
        splitRecipientList(current ?? "").map(recipientAddress),
      );
      const removed = removedByUser.current[field];
      for (const recipient of splitRecipientList(previous[field] ?? "")) {
        const address = recipientAddress(recipient);
        if (!currentAddresses.has(address)) removed.add(address);
      }
      for (const address of currentAddresses) removed.delete(address);
      setValue(
        field,
        rebaseRecipients({
          current,
          previousDefault: previous[field],
          nextDefault: next[field],
          removedByUser: removed,
        }),
        { shouldDirty: true },
      );
    }
  }, [cc, getValues, setValue, to]);
}

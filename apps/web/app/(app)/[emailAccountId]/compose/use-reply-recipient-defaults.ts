import { useEffect, useRef } from "react";
import { rebaseRecipients } from "./compose-recipients";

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
  useEffect(() => {
    const previous = previousDefaults.current;
    const next = { to, cc };
    previousDefaults.current = next;
    for (const field of ["to", "cc"] as const) {
      if (previous[field] === next[field]) continue;
      setValue(
        field,
        rebaseRecipients({
          current: getValues(field),
          previousDefault: previous[field],
          nextDefault: next[field],
        }),
        { shouldDirty: true },
      );
    }
  }, [cc, getValues, setValue, to]);
}

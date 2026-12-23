import { useCallback, useRef, useState } from "react";
import {
  claimComposeAction,
  type ComposeAction,
} from "@/utils/mail-engine/compose-policy";

export function useComposeAction() {
  const [action, setAction] = useState<ComposeAction | null>(null);
  // Claim the form before async validation, even for two shortcuts in one render.
  const owner = useRef<ComposeAction | null>(null);
  const run = useCallback(
    async (next: ComposeAction, perform: () => Promise<unknown>) => {
      const claimed = claimComposeAction(owner.current, next);
      if (!claimed) return;
      owner.current = claimed;
      setAction(claimed);
      try {
        await perform();
      } finally {
        owner.current = null;
        setAction(null);
      }
    },
    [],
  );
  return { action, run };
}

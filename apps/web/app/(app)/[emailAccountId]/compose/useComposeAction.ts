import { useCallback, useRef, useState } from "react";

type ComposeAction = "send" | "discard" | "popOut";

export function useComposeAction() {
  const [action, setAction] = useState<ComposeAction | null>(null);
  // Claim the form before async validation, even for two shortcuts in one render.
  const busy = useRef(false);
  const run = useCallback(
    async (next: ComposeAction, perform: () => Promise<unknown>) => {
      if (busy.current) return;
      busy.current = true;
      setAction(next);
      try {
        await perform();
      } finally {
        busy.current = false;
        setAction(null);
      }
    },
    [],
  );
  return { action, run };
}

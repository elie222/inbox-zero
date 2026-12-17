import { useEffect, useRef } from "react";

// The mail screen owns the keyboard, so its shortcuts can resolve sequences
// (`g` then `o`) before a key reaches the open conversation. The conversation
// listens for the commands meant for it here instead of binding keys itself.

export type ReaderCommand =
  | "expandMessage"
  | "expandAllMessages"
  | "nextMessage"
  | "previousMessage"
  | "openLinksAndAttachments";

const READER_COMMAND_EVENT = "inboxzero:reader-command";

export function dispatchReaderCommand(command: ReaderCommand) {
  window.dispatchEvent(
    new CustomEvent<ReaderCommand>(READER_COMMAND_EVENT, { detail: command }),
  );
}

export function useReaderCommands(
  enabled: boolean,
  onCommand: (command: ReaderCommand) => void,
) {
  const onCommandRef = useRef(onCommand);
  onCommandRef.current = onCommand;

  useEffect(() => {
    if (!enabled) return;
    const listener = (event: Event) => {
      onCommandRef.current((event as CustomEvent<ReaderCommand>).detail);
    };
    window.addEventListener(READER_COMMAND_EVENT, listener);
    return () => window.removeEventListener(READER_COMMAND_EVENT, listener);
  }, [enabled]);
}

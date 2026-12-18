import { BellOffIcon } from "lucide-react";
import { Trans } from "@lingui/react/macro";
import { getShortcutHint } from "@/lib/shortcuts/registry";

/** The Muted view with nothing in it. */
export function MutedEmptyState() {
  const shortcut = getShortcutHint("toggleMute");
  return (
    <div className="mx-auto flex max-w-sm flex-col items-center gap-3 px-6 py-12 text-center">
      <BellOffIcon aria-hidden className="size-8 text-muted-foreground" />
      <h2 className="font-medium text-foreground">
        <Trans>No muted conversations</Trans>
      </h2>
      <p className="text-muted-foreground text-sm">
        <Trans>
          Press {shortcut} on a conversation to mute it. It is marked done, and
          new replies skip your inbox.
        </Trans>
      </p>
    </div>
  );
}

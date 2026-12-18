"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useSyncExternalStore } from "react";
import { Switch } from "@/components/ui/switch";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item";
import {
  isShortcutCoachingEnabled,
  SHORTCUT_COACHING_CHANGE_EVENT,
  setShortcutCoachingEnabled,
} from "@/lib/shortcuts/shortcut-coaching";

/** Switches the "Next time press E" hints after mouse clicks on or off. */
export function KeyboardHintsSection() {
  const { t } = useLingui();
  const enabled = useSyncExternalStore(
    subscribe,
    () => isShortcutCoachingEnabled(),
    () => true,
  );

  return (
    <Item size="sm">
      <ItemContent>
        <ItemTitle>
          <Trans>Keyboard hints</Trans>
        </ItemTitle>
        <ItemDescription>
          <Trans>
            After you click a button that has a shortcut, show its key. Once a
            day per action, on this device.
          </Trans>
        </ItemDescription>
      </ItemContent>
      <ItemActions>
        <Switch
          aria-label={t`Toggle keyboard hints`}
          checked={enabled}
          onCheckedChange={(checked) => setShortcutCoachingEnabled(checked)}
        />
      </ItemActions>
    </Item>
  );
}

function subscribe(onChange: () => void) {
  window.addEventListener(SHORTCUT_COACHING_CHANGE_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(SHORTCUT_COACHING_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

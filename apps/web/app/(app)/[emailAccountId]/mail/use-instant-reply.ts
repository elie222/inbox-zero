"use client";

import { useCallback } from "react";
import { usePremium } from "@/hooks/usePremium";

/**
 * Instant Reply's on/off state for the mail screen. Suggestions are asked for
 * only once the saved setting is known to be on and the account has AI
 * access, so opening a conversation before the settings load, or without AI,
 * never starts a model call.
 */
export function useInstantReply({
  enabled,
  updatePreferences,
}: {
  /** The screen account's saved setting; undefined until the settings load. */
  enabled: boolean | undefined;
  updatePreferences: (preferences: { instantReply: boolean }) => unknown;
}) {
  const { hasAiAccess } = usePremium();

  const toggle = useCallback(
    () => updatePreferences({ instantReply: !enabled }),
    [enabled, updatePreferences],
  );

  return {
    /** The saved setting, as View options shows it. */
    instantReplySetting: enabled === true,
    /** Whether the reader asks for suggestions. */
    instantReply: hasAiAccess && enabled === true,
    toggleInstantReply: enabled === undefined ? undefined : toggle,
  };
}

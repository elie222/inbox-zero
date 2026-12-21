"use client";

import { useLingui } from "@lingui/react/macro";
import { useCallback } from "react";
import { toastSuccess } from "@/components/Toast";
import { usePremium } from "@/hooks/usePremium";

/**
 * Auto Summarize's on/off state for the mail screen. The screen's own setting
 * decides for every thread it shows, the All accounts view included, so the
 * I key, View options and the reader agree. Without AI access the feature
 * cannot run, so there is nothing to toggle: the toggle is undefined, which
 * leaves I unbound and keeps it out of Cmd+K and View options.
 */
export function useAutoSummarize({
  enabled,
  updatePreferences,
}: {
  /**
   * The screen account's saved setting; undefined until the settings load,
   * when nothing is summarized, so no model call starts before the setting
   * is known.
   */
  enabled: boolean | undefined;
  updatePreferences: (preferences: { autoSummarize: boolean }) => unknown;
}) {
  const { t } = useLingui();
  const { hasAiAccess } = usePremium();

  const toggle = useCallback(() => {
    const enabling = !enabled;
    updatePreferences({ autoSummarize: enabling });
    toastSuccess({
      description: enabling ? t`Auto Summarize on` : t`Auto Summarize off`,
    });
  }, [enabled, t, updatePreferences]);

  return {
    /** Whether the reader shows the summary line. */
    autoSummarize: hasAiAccess && enabled === true,
    toggleAutoSummarize:
      hasAiAccess && enabled !== undefined ? toggle : undefined,
  };
}

import { NEXT_ACTION_NOT_FOUND_HEADER } from "next/dist/client/components/app-router-headers";
import { toast } from "sonner";
import { hasActiveEditor, reloadAtNextSafeMoment } from "./safe-reload";
import { claimAutomaticReload } from "./automatic-reload";

let cancelPendingReload: (() => void) | undefined;

// A window left open across a deploy still calls the previous build's server
// action ids, which Next.js rejects with UnrecognizedActionError. Call sites
// catch that error in many different ways, so this watches the one place every
// action call passes through: the response Next.js marks as "action not found".
export function installStaleDeploymentReload() {
  const fetchBeforeInstall = window.fetch;
  window.fetch = async (...args) => {
    const response = await fetchBeforeInstall(...args);
    if (response.headers.get(NEXT_ACTION_NOT_FOUND_HEADER) === "1") {
      handleStaleDeployment();
    }
    return response;
  };
}

function handleStaleDeployment() {
  const reload = () => {
    cancelPendingReload = undefined;
    if (!claimAutomaticReload()) return false;
    window.location.reload();
    return true;
  };
  // A stale server action fails while the user is actively interacting with a
  // visible tab, so waiting for the tab to hide leaves every click broken.
  // Reload immediately unless a composer or text input is active.
  if (!hasActiveEditor()) {
    cancelPendingReload?.();
    if (reload()) return;
  } else if (!cancelPendingReload) {
    cancelPendingReload = reloadAtNextSafeMoment(reload);
  }
  // When recovery is deferred (composer/input open) or the automatic loop guard
  // blocks it, show a persistent toast with a manual Reload button.
  toast.error("App updated. Reload to complete this action.", {
    id: "stale-action-error",
    duration: Number.POSITIVE_INFINITY,
    action: {
      label: "Reload",
      onClick: () => window.location.reload(),
    },
  });
}

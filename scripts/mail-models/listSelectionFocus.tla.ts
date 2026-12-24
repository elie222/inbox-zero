import {
  reconcileFocusedIndex,
  reconcileSelectionAnchors,
} from "../../apps/web/utils/mail-engine/mail-ui-policy.ts";

// User selects/focuses thread "b", then rows insert or remove above "b".
// Focus and selection anchors must stay pinned to "b" until "b" leaves.
let hasTopExtra = false;
let hasB = true;
let selectedB = false;
let focusedKey: string | undefined = "a";
let focusedIndex = 0;
let anchorKey: string | null = null;
let drifted = false;

export function focusAndAnchorB() {
  if (!hasB || selectedB) return;
  selectedB = true;
  focusedKey = "b";
  focusedIndex = hasTopExtra ? 2 : 1;
  anchorKey = "b";
}

export function insertAbove() {
  if (hasTopExtra) return;
  hasTopExtra = true;
  reconcile();
}

export function removeAbove() {
  if (!hasTopExtra) return;
  hasTopExtra = false;
  reconcile();
}

export function removeB() {
  if (!hasB) return;
  hasB = false;
  reconcile();
}

function reconcile() {
  const orderedIds: string[] = [];
  if (hasTopExtra) orderedIds.push("x");
  orderedIds.push("a");
  if (hasB) orderedIds.push("b");
  orderedIds.push("c");

  const nextFocus = reconcileFocusedIndex({
    previousKey: focusedKey,
    focusedIndex,
    orderedIds,
  });
  const nextSelection = reconcileSelectionAnchors({
    orderedIds,
    selectedIds: selectedB && hasB ? ["b"] : [],
    anchorKey,
    baseSelection: null,
    lastToggledKey: anchorKey,
  });

  if (
    selectedB &&
    hasB &&
    (nextFocus.key !== "b" || nextSelection.anchorKey !== "b")
  ) {
    drifted = true;
  }
  focusedKey = nextFocus.key;
  focusedIndex = nextFocus.index;
  anchorKey = nextSelection.anchorKey;
}

export function focusAndAnchorStable() {
  return (
    !drifted &&
    (!selectedB || !hasB || (focusedKey === "b" && anchorKey === "b"))
  );
}

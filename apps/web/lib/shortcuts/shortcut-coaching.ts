import { getShortcutHint, SHORTCUTS, type ShortcutId } from "./registry";

/**
 * Keyboard coaching: after a mouse click on a control that has a shortcut,
 * Superhuman says "Next time press E". The hint for one action shows at most
 * once a day, and the user can switch hints off. Both live in this browser's
 * storage, so the choice follows the device, like the help dialog's keys.
 */

const SHOWN_STORAGE_KEY = "inbox-zero:shortcut-coaching:shown";
const DISABLED_STORAGE_KEY = "inbox-zero:shortcut-coaching:disabled";
/** Fired on window when the setting changes, for components that show it. */
export const SHORTCUT_COACHING_CHANGE_EVENT = "inbox-zero:shortcut-coaching";

/** Marks a control (or a menu item's key hint) with the shortcut it stands for. */
export const SHORTCUT_ID_ATTRIBUTE = "data-shortcut-id";

const CONTROL_SELECTOR =
  'button, a[href], [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="tab"], [role="option"]';

const MENU_ITEM_SELECTOR = '[role^="menuitem"]';

type CoachingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function isShortcutCoachingEnabled(
  storage: CoachingStorage | null = browserStorage(),
): boolean {
  try {
    return storage?.getItem(DISABLED_STORAGE_KEY) !== "1";
  } catch {
    return true;
  }
}

export function setShortcutCoachingEnabled(
  enabled: boolean,
  storage: CoachingStorage | null = browserStorage(),
) {
  try {
    if (enabled) storage?.removeItem(DISABLED_STORAGE_KEY);
    else storage?.setItem(DISABLED_STORAGE_KEY, "1");
  } catch {
    // Private mode or a full quota: the hint keeps its current state.
  }
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event(SHORTCUT_COACHING_CHANGE_EVENT));
}

/**
 * Whether to show the hint for this action now. Records the showing, so a
 * second click the same day stays quiet.
 */
export function takeShortcutCoaching(
  id: ShortcutId,
  {
    storage = browserStorage(),
    now = new Date(),
  }: { storage?: CoachingStorage | null; now?: Date } = {},
): boolean {
  if (!storage || !isShortcutCoachingEnabled(storage)) return false;
  const today = localDay(now);
  const shown = readShown(storage);
  if (shown[id] === today) return false;
  // Older days are dropped so the record never grows past one day's actions.
  const next: Record<string, string> = { [id]: today };
  for (const [key, day] of Object.entries(shown))
    if (day === today) next[key] = day;
  try {
    storage.setItem(SHOWN_STORAGE_KEY, JSON.stringify(next));
  } catch {
    return false;
  }
  return true;
}

/**
 * The shortcut behind a mouse click, or null for a keyboard activation, a
 * touch, or a control without one. A control names it itself
 * (`data-shortcut-id`, set by `Tooltip shortcuts`) or through the key hint it
 * shows, as menu items do.
 */
export function findClickedShortcut(event: MouseEvent): ShortcutId | null {
  // Enter or Space on a focused control also fires click, with no clicks counted.
  if (event.detail === 0) return null;
  if ((event as Partial<PointerEvent>).pointerType === "touch") return null;
  const target = event.target;
  if (!(target instanceof Element)) return null;

  const marked = target.closest(`[${SHORTCUT_ID_ATTRIBUTE}]`);
  const control = target.closest(CONTROL_SELECTOR);
  // A marked element outside the clicked control belongs to some container.
  const own =
    marked && (!control || control === marked || control.contains(marked))
      ? marked
      : // Only a menu item names its shortcut through a key hint inside it.
        // Other controls hold unrelated marked controls (a list row holds its
        // checkbox, whose shortcut selects rather than opens).
        control?.matches(MENU_ITEM_SELECTOR)
        ? control.querySelector(`[${SHORTCUT_ID_ATTRIBUTE}]`)
        : null;
  const id = own?.getAttribute(SHORTCUT_ID_ATTRIBUTE);
  return id && SHORTCUTS.some((entry) => entry.id === id)
    ? (id as ShortcutId)
    : null;
}

/** The keys the hint names, as the help dialog shows them. */
export function shortcutCoachingKeys(id: ShortcutId): string {
  return getShortcutHint(id);
}

function readShown(storage: CoachingStorage): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(
      storage.getItem(SHOWN_STORAGE_KEY) ?? "{}",
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

function localDay(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function browserStorage(): CoachingStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

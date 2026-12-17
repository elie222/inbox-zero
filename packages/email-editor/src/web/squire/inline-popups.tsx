import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import styles from "../EmailEditor.module.css";
import type { EmojiEntry } from "./emoji-data";
import { placePopover } from "./placement";

/** Text colours offered by the toolbar and ⌘O, in palette order. */
export const TEXT_COLORS: readonly { label: string; value: string | null }[] = [
  { label: "Default", value: null },
  { label: "Gray", value: "#6b7280" },
  { label: "Red", value: "#dc2626" },
  { label: "Orange", value: "#ea580c" },
  { label: "Yellow", value: "#ca8a04" },
  { label: "Green", value: "#16a34a" },
  { label: "Blue", value: "#2563eb" },
  { label: "Purple", value: "#9333ea" },
  { label: "Pink", value: "#db2777" },
];

type Anchor = { bottom: number; left: number; right: number; top: number };

// Popups are portalled and fixed so containers that clip their overflow
// cannot hide them; they open below the anchor, or above it near the bottom.
function usePlacement(anchor: Anchor) {
  const ref = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<{
    left: number;
    top: number;
  } | null>(null);
  useLayoutEffect(() => {
    setPlacement(
      placePopover({
        align: "start",
        anchor,
        bounds: {
          bottom: window.innerHeight,
          left: 0,
          right: window.innerWidth,
          top: 0,
        },
        size: {
          height: ref.current?.offsetHeight ?? 0,
          width: ref.current?.offsetWidth ?? 0,
        },
      }),
    );
  }, [anchor]);
  const style = {
    left: placement?.left ?? anchor.left,
    top: placement?.top ?? anchor.bottom,
    visibility: placement ? undefined : ("hidden" as const),
  };
  return { ref, style };
}

export function EmojiPicker({
  anchor,
  emoji,
  onSelect,
  selectedIndex,
}: {
  anchor: Anchor;
  emoji: EmojiEntry[];
  onSelect: (entry: EmojiEntry) => void;
  selectedIndex: number;
}) {
  const { ref, style } = usePlacement(anchor);
  return createPortal(
    <div className={styles.squireToolbar} ref={ref} style={style}>
      <div
        aria-label="Emoji"
        className={styles.inlinePopup}
        data-email-editor-emoji-picker=""
        role="listbox"
      >
        {emoji.map((entry, index) => (
          <button
            aria-selected={index === selectedIndex}
            className={`${styles.inlinePopupItem} ${
              index === selectedIndex ? styles.inlinePopupItemActive : ""
            }`}
            key={entry.name}
            onClick={() => onSelect(entry)}
            onMouseDown={(event) => event.preventDefault()}
            role="option"
            type="button"
          >
            <span aria-hidden="true" className={styles.inlinePopupEmoji}>
              {entry.char}
            </span>
            <span>:{entry.name}:</span>
          </button>
        ))}
      </div>
    </div>,
    document.body,
  );
}

export function ColorPalette({
  anchor,
  onSelect,
  selectedIndex,
}: {
  anchor: Anchor;
  onSelect: (color: string | null) => void;
  selectedIndex: number;
}) {
  const { ref, style } = usePlacement(anchor);
  return createPortal(
    <div className={styles.squireToolbar} ref={ref} style={style}>
      <div
        aria-label="Text color"
        className={`${styles.inlinePopup} ${styles.colorPalette}`}
        data-email-editor-color-palette=""
        role="listbox"
      >
        {TEXT_COLORS.map((color, index) => (
          <button
            aria-label={color.label}
            aria-selected={index === selectedIndex}
            className={`${styles.colorSwatch} ${
              index === selectedIndex ? styles.inlinePopupItemActive : ""
            }`}
            key={color.label}
            onClick={() => onSelect(color.value)}
            onMouseDown={(event) => event.preventDefault()}
            role="option"
            title={`${color.label} (${index + 1})`}
            type="button"
          >
            <span
              aria-hidden="true"
              className={styles.colorSwatchDot}
              style={{
                background:
                  color.value ?? "hsl(var(--foreground, 222 47% 11%))",
              }}
            />
          </button>
        ))}
      </div>
    </div>,
    document.body,
  );
}

"use client";

import { forwardRef, lazy, Suspense, useState } from "react";
import { prepareEmailBodySignatureHtml } from "../core/email-body";
import {
  type EmailBodyMode,
  sanitizePreservedEmailHtmlForPreview,
} from "../core/email-html";
import styles from "./EmailEditor.module.css";

export type EmailEditorValue = {
  editableHtml: string;
  inlineContentIds: string[];
  mode: EmailBodyMode;
  preservedBlockIds: string[];
};

export type EmailEditorState = Omit<EmailEditorValue, "editableHtml">;

export type EmailEditorPreservedBlock = {
  id: string;
  kind: "quote" | "signature";
  html: string;
};

export type EmailEditorSlashTrigger = {
  /** The character that opened it: "/" or ";". */
  character?: "/" | ";";
  query: string;
  rect: DOMRect;
};

/** A selection kept while focus is elsewhere, to be replaced later. */
export type EmailEditorSelection = {
  readonly text: string;
  readonly range: Range;
};

export type EmailEditorHandle = {
  focus: () => void;
  getSelectedText: () => string;
  // The message as plain text, without the signature or the quoted reply.
  getBodyText: () => string;
  // The current selection inside the message, or null when nothing is
  // selected.
  captureSelection: () => EmailEditorSelection | null;
  // Replaces a captured selection. Sanitized and undoable like typing.
  replaceSelection: (selection: EmailEditorSelection, html: string) => boolean;
  // Replaces the message above the signature, keeping the signature and the
  // quoted reply. Sanitized and undoable like typing.
  replaceBody: (html: string) => boolean;
  getValue: () => EmailEditorValue;
  insertHtml: (html: string) => boolean;
  insertText: (text: string) => boolean;
  // Quotes plain text at the caret on its own lines, leaving the caret on a
  // fresh line below the quote.
  insertQuote: (text: string) => boolean;
  insertInlineImage: (image: {
    alt: string;
    contentId: string;
    previewUrl: string;
  }) => boolean;
  removeInlineImage: (contentId: string) => boolean;
  // Swaps the signature for another, adding it if there was none. Empty HTML
  // removes it. The rest of the message is kept as written.
  replaceSignature: (html: string) => boolean;
  // Inserts HTML above the message as one undo step, leaving the caret where
  // the message starts below it.
  prependHtml: (html: string) => boolean;
  // Removes the first line of the message as one undo step when its text is
  // exactly `text`, together with the blank line below it.
  removeLeadingLine: (text: string) => boolean;
  // HTML of the first block of the message that holds any text. Cheap enough
  // to read on every keystroke, unlike getValue().
  getLeadingHtml: () => string;
  // True while undo or redo is changing the message, including during the
  // onStateChange call it causes.
  isChangingHistory: () => boolean;
  // Replaces the "/query" or ";query" reported by onSlashTrigger.
  replaceSlashTrigger: (html: string) => boolean;
};

export type EmailEditorProps = {
  appearance?: "contained" | "seamless";
  initialHtml: string;
  mode?: EmailBodyMode;
  preservedBlocks?: EmailEditorPreservedBlock[];
  placeholder?: string;
  autofocus?: boolean;
  onStateChange?: (state: EmailEditorState) => void;
  onImageFiles?: (files: File[]) => void;
  // Called after ⌘Z or ⌘⇧Z changed the message.
  onHistoryChange?: (direction: "undo" | "redo") => void;
  // A "/" or ";" typed at a line start or after whitespace.
  onSlashTrigger?: (trigger: EmailEditorSlashTrigger | null) => void;
  // Keys typed while a slash trigger is open. Return true when handled.
  onSlashKeyDown?: (event: KeyboardEvent) => boolean;
  // Maps remote image URLs to proxied URLs for display. Images without a
  // mapping show their alt text; sent HTML keeps the original addresses.
  resolveRemoteImages?: (
    sources: string[],
  ) => Promise<Record<string, string | null>>;
};

// Squire touches the DOM when its module loads, so it must stay out of
// server rendering.
const loadSquireEmailEditor = () => import("./squire/SquireEmailEditor");

const SquireEmailEditor = lazy(() =>
  loadSquireEmailEditor().then((module) => ({
    default: module.SquireEmailEditor,
  })),
);

/** Fetches the editor ahead of use, in the browser only, so it is usually loaded before it opens. */
export function preloadEmailEditor() {
  loadSquireEmailEditor().catch(() => {
    // Rendering the editor retries the download behind its own fallback.
  });
}

export const EmailEditor = forwardRef<EmailEditorHandle, EmailEditorProps>(
  function EmailEditor(
    {
      appearance = "contained",
      initialHtml,
      mode = "original",
      preservedBlocks = [],
      placeholder = "Write a message…",
      autofocus = true,
      onStateChange,
      onImageFiles,
      onHistoryChange,
      onSlashKeyDown,
      onSlashTrigger,
      resolveRemoteImages,
    },
    ref,
  ) {
    const [initialState] = useState(() => ({
      initialHtml,
      appearance,
      mode,
      placeholder,
      autofocus,
      preservedBlocks: preservedBlocks.map((block) => ({
        id: block.id,
        kind: block.kind,
        previewHtml: sanitizePreservedEmailHtmlForPreview(block.html),
        editableHtml:
          block.kind === "signature"
            ? (prepareEmailBodySignatureHtml(block.html) ?? undefined)
            : undefined,
      })),
    }));

    return (
      <Suspense fallback={<div className={styles.surface} aria-busy="true" />}>
        <SquireEmailEditor
          ref={ref}
          appearance={initialState.appearance}
          autofocus={initialState.autofocus}
          initialHtml={initialState.initialHtml}
          initialMode={initialState.mode}
          onHistoryChange={onHistoryChange}
          onImageFiles={onImageFiles}
          onSlashKeyDown={onSlashKeyDown}
          onSlashTrigger={onSlashTrigger}
          onStateChange={onStateChange}
          placeholder={initialState.placeholder}
          preservedBlocks={initialState.preservedBlocks}
          resolveRemoteImages={resolveRemoteImages}
        />
      </Suspense>
    );
  },
);

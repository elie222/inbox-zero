"use client";

import {
  type CSSProperties,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Marked } from "marked";
import Squire from "squire-rte";
import { prepareEmailBodySignatureHtml } from "../../core/email-body";
import type { EmailBodyMode } from "../../core/email-html";
import { SIGNATURE_CONTAINER_ATTRIBUTE } from "../../core/email-profile";
import type {
  EmailEditorHandle,
  EmailEditorSlashTrigger,
  EmailEditorState,
  EmailEditorValue,
} from "../EmailEditor";
import { LinkPanel, openSafeLink } from "../link-panel";
import {
  type ActivePreservedBlock,
  PreservedBlocksToggle,
  QuotePreview,
  type RenderedPreservedEmailBlock,
} from "../preserved-block";
import {
  ORIGINAL_IMAGE_SOURCE_ATTRIBUTE,
  restoreOriginalImageSources,
  sanitizeEmailHtmlToFragment,
} from "../sanitize-dom";
import styles from "../EmailEditor.module.css";
import {
  EMPTY_FORMAT_STATE,
  type FormatState,
  readFormatState,
  SelectionToolbar,
  toggleMark,
} from "./selection-toolbar";
import { type EmojiEntry, findEmojiByName, searchEmoji } from "./emoji-data";
import { type EmojiTriggerMatch, findEmojiTrigger } from "./emoji-trigger";
import { ColorPalette, EmojiPicker, TEXT_COLORS } from "./inline-popups";
import { placePopover, visibleBounds } from "./placement";
import { findSlashTrigger, type SlashTriggerMatch } from "./slash-trigger";

type PopupAnchor = { bottom: number; left: number; right: number; top: number };

type SquireEmailEditorProps = {
  appearance: "contained" | "seamless";
  autofocus: boolean;
  initialHtml: string;
  initialMode: EmailBodyMode;
  placeholder: string;
  preservedBlocks: RenderedPreservedEmailBlock[];
  onHistoryChange?: (direction: "undo" | "redo") => void;
  onImageFiles?: (files: File[]) => void;
  onSlashKeyDown?: (event: KeyboardEvent) => boolean;
  onSlashTrigger?: (trigger: EmailEditorSlashTrigger | null) => void;
  onStateChange?: (state: EmailEditorState) => void;
  resolveRemoteImages?: (
    sources: string[],
  ) => Promise<Record<string, string | null>>;
};

// Undo and redo replace the whole document, so the signature's collapsed or
// removed state has to be reconciled with the restored snapshot afterwards.
class EmailSquire extends Squire {
  isChangingHistory = false;
  onHistoryChange?: (direction: "undo" | "redo") => void;

  override undo() {
    return this.changeHistory("undo", () => super.undo());
  }

  override redo() {
    return this.changeHistory("redo", () => super.redo());
  }

  // Changes made through modifyDocument leave Squire in its "just undone"
  // state, where saving an undo step is skipped. Edits made outside typing
  // must still be undoable.
  saveEditUndoState() {
    this._isInUndoState = false;
    this.saveUndoState();
  }

  // Applies a change made outside typing as one undo step: undo brings back
  // the document as it was before, and redo brings the change back.
  editAsUndoStep(change: () => void) {
    this.saveEditUndoState();
    this.modifyDocument(change);
    // Leaving the "just saved" state makes undo record this version first.
    this._isInUndoState = false;
  }

  private changeHistory(direction: "undo" | "redo", change: () => Squire) {
    // Undo saves the current state before stepping back, and a collapsed
    // signature can make two snapshots render alike, so check both.
    const before = this.getRoot().innerHTML;
    const undoIndex = this._undoIndex;
    this.isChangingHistory = true;
    try {
      change();
      if (
        this.getRoot().innerHTML !== before ||
        this._undoIndex !== undoIndex
      ) {
        this.onHistoryChange?.(direction);
      }
    } finally {
      this.isChangingHistory = false;
    }
    return this;
  }
}

function normalizeLineText(text: string | null | undefined) {
  return (text ?? "").replace(/\u00a0/gu, " ").trim();
}

// The first top-level node above the signature that holds any text.
function findLeadingBlock(
  root: HTMLElement | null,
  signature: HTMLElement | null,
): ChildNode | null {
  for (const node of root?.childNodes ?? []) {
    if (node === signature) return null;
    if (normalizeLineText(node.textContent)) return node;
  }
  return null;
}

const MODIFIER_KEY =
  typeof navigator !== "undefined" &&
  /Mac OS X|iPhone|iPad/u.test(navigator.userAgent)
    ? "Meta-"
    : "Ctrl-";

export const SquireEmailEditor = forwardRef<
  EmailEditorHandle,
  SquireEmailEditorProps
>(function SquireEmailEditor(props, ref) {
  const { appearance, autofocus, initialHtml, initialMode, placeholder } =
    props;
  const propsRef = useRef(props);
  propsRef.current = props;

  const [{ quoteBlock, signatureHtml, preservedBlockIds }] = useState(() => ({
    quoteBlock: props.preservedBlocks.find((block) => block.kind === "quote"),
    signatureHtml: props.preservedBlocks.find(
      (block) => block.kind === "signature",
    )?.editableHtml,
    preservedBlockIds: props.preservedBlocks.map((block) => block.id),
  }));

  const rootRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<EmailSquire | null>(null);
  const [editor, setEditor] = useState<EmailSquire | null>(null);
  const squireBodyRef = useRef<HTMLDivElement>(null);
  const preservedToggleRef = useRef<HTMLDivElement>(null);

  // The signature element is detached from the editable root while collapsed,
  // so select-all, deletes and typing can never change it unseen.
  const signatureRef = useRef<HTMLElement | null>(null);
  // Content typed below the shown signature stays below it while collapsed.
  const signatureTailRef = useRef<Node[]>([]);
  const [signaturePresent, setSignaturePresentState] = useState(false);
  const signaturePresentRef = useRef(false);
  const [expanded, setExpandedState] = useState(false);
  const expandedRef = useRef(false);
  const signatureExpanded = signaturePresent && expanded;

  // An untouched draft is sent exactly as loaded; "dirty" means the content
  // differs from what was loaded, not merely that the DOM was touched.
  const dirtyRef = useRef(false);
  const baselineRef = useRef("");
  // Undo can bring back a deleted signature; redo has to delete it again.
  const restoredSignaturesRef = useRef(0);
  const focusedRef = useRef(false);
  const [formatState, setFormatState] =
    useState<FormatState>(EMPTY_FORMAT_STATE);
  const [toolbarPosition, setToolbarPosition] = useState<{
    bottom: number;
    centerX: number;
    top: number;
  } | null>(null);
  const [linkPanel, setLinkPanel] = useState<{
    anchor: DOMRect;
    href: string;
    key: number;
    range: Range;
  } | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const linkPanelRef = useRef<HTMLDivElement>(null);
  const [linkPanelPosition, setLinkPanelPosition] = useState<{
    left: number;
    top: number;
  } | null>(null);

  const slashRef = useRef<SlashTriggerMatch | null>(null);
  const dismissedSlashRef = useRef<{ node: Node; offset: number } | null>(null);

  // ":name" opens an emoji list at the caret.
  const emojiRef = useRef<EmojiTriggerMatch | null>(null);
  const dismissedEmojiRef = useRef<{ node: Node; offset: number } | null>(null);
  const [emojiPicker, setEmojiPickerState] = useState<{
    anchor: PopupAnchor;
    emoji: EmojiEntry[];
    selectedIndex: number;
  } | null>(null);
  const emojiPickerRef = useRef(emojiPicker);
  const setEmojiPicker = useCallback((next: typeof emojiPicker) => {
    emojiPickerRef.current = next;
    setEmojiPickerState(next);
  }, []);

  // ⌘O and the toolbar's colour button open a palette for the selection.
  const [colorPalette, setColorPaletteState] = useState<{
    anchor: PopupAnchor;
    range: Range;
    selectedIndex: number;
  } | null>(null);
  const colorPaletteRef = useRef(colorPalette);
  const setColorPalette = useCallback((next: typeof colorPalette) => {
    colorPaletteRef.current = next;
    setColorPaletteState(next);
  }, []);
  const imageSourcesRef = useRef(new Map<string, string | null>());

  const setSignaturePresent = useCallback((present: boolean) => {
    signaturePresentRef.current = present;
    setSignaturePresentState(present);
  }, []);

  // Cheap enough to run on every keystroke; the full HTML is only serialized
  // when the value is read.
  const readState = useCallback((): EmailEditorState => {
    const root = rootRef.current;
    const signature = signatureRef.current;
    const detachedSignature =
      signaturePresentRef.current && signature && !root?.contains(signature)
        ? signature
        : null;
    const inlineContentIds = [
      ...(root?.querySelectorAll("img[data-content-id]") ?? []),
      ...(detachedSignature?.querySelectorAll("img[data-content-id]") ?? []),
      ...signatureTailRef.current.flatMap((node) =>
        node instanceof Element
          ? [
              ...(node.matches("img[data-content-id]") ? [node] : []),
              ...node.querySelectorAll("img[data-content-id]"),
            ]
          : [],
      ),
    ].map((image) => image.getAttribute("data-content-id") ?? "");

    if (!dirtyRef.current) {
      return { inlineContentIds, mode: initialMode, preservedBlockIds };
    }
    return {
      inlineContentIds,
      mode: "edited",
      // An edited signature is part of the editable HTML from here on.
      preservedBlockIds: quoteBlock ? [quoteBlock.id] : [],
    };
  }, [initialMode, preservedBlockIds, quoteBlock]);

  const serializeContent = useCallback(() => {
    const template = document.createElement("template");
    template.innerHTML = editorRef.current?.getHTML() ?? "";
    removePlaceholderBreaks(template.content);
    // Squire links a typed URL only once a space or Enter follows it, so a
    // URL that ends the message would otherwise go out as plain text.
    editorRef.current?.addDetectedLinks(template.content, template.content);
    const signature = signatureRef.current;
    if (
      signaturePresentRef.current &&
      signature &&
      !rootRef.current?.contains(signature)
    ) {
      template.content.append(signature.cloneNode(true));
    }
    for (const node of signatureTailRef.current) {
      template.content.append(node.cloneNode(true));
    }
    return restoreOriginalImageSources(template.innerHTML);
  }, []);

  const markEdited = useCallback(() => {
    if (dirtyRef.current) return;
    dirtyRef.current = serializeContent() !== baselineRef.current;
  }, [serializeContent]);

  const readValue = useCallback((): EmailEditorValue => {
    const state = readState();
    return {
      ...state,
      editableHtml: dirtyRef.current ? serializeContent() : initialHtml,
    };
  }, [initialHtml, readState, serializeContent]);

  const emitState = useCallback(() => {
    propsRef.current.onStateChange?.(readState());
  }, [readState]);

  const updateEmptyState = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const first = root.firstElementChild;
    const second = first?.nextElementSibling;
    const empty =
      Boolean(first) &&
      first !== signatureRef.current &&
      !first?.textContent?.trim() &&
      !first?.querySelector("img") &&
      (!second || second === signatureRef.current);
    // Squire observes its root, so state for styling lives on the wrapper.
    root.parentElement?.toggleAttribute("data-email-editor-empty", empty);
  }, []);

  const resolveImages = useCallback(() => {
    const currentEditor = editorRef.current;
    const root = rootRef.current;
    if (!currentEditor || !root) return;
    const cache = imageSourcesRef.current;
    const images = () => {
      const detached =
        signatureRef.current && !root.contains(signatureRef.current)
          ? [
              ...signatureRef.current.querySelectorAll<HTMLImageElement>(
                `img[${ORIGINAL_IMAGE_SOURCE_ATTRIBUTE}]:not([src])`,
              ),
            ]
          : [];
      return [
        ...root.querySelectorAll<HTMLImageElement>(
          `img[${ORIGINAL_IMAGE_SOURCE_ATTRIBUTE}]:not([src])`,
        ),
        ...detached,
      ];
    };
    const applyCached = () => {
      const updates = images().flatMap((image) => {
        const proxied = cache.get(
          image.getAttribute(ORIGINAL_IMAGE_SOURCE_ATTRIBUTE) ?? "",
        );
        return proxied ? [{ image, proxied }] : [];
      });
      if (!updates.length) return;
      currentEditor.modifyDocument(() => {
        for (const { image, proxied } of updates) {
          image.setAttribute("src", proxied);
        }
      });
    };

    const resolver = propsRef.current.resolveRemoteImages;
    const pending = [
      ...new Set(
        images().map(
          (image) => image.getAttribute(ORIGINAL_IMAGE_SOURCE_ATTRIBUTE) ?? "",
        ),
      ),
    ].filter((source) => source && !cache.has(source));
    applyCached();
    if (!resolver || !pending.length) return;

    for (const source of pending) cache.set(source, null);
    resolver(pending)
      .then((resolved) => {
        for (const source of pending) {
          const proxied = resolved[source];
          if (proxied && /^(?:https?:\/\/|\/(?!\/))/iu.test(proxied)) {
            cache.set(source, proxied);
          }
        }
        // A StrictMode remount replaces the editor while this is in flight.
        if (editorRef.current) resolveImagesRef.current();
      })
      .catch(() => {
        for (const source of pending) cache.delete(source);
      });
  }, []);
  const resolveImagesRef = useRef(resolveImages);
  resolveImagesRef.current = resolveImages;

  const updateSlashTrigger = useCallback(() => {
    const currentEditor = editorRef.current;
    const onSlashTrigger = propsRef.current.onSlashTrigger;
    if (!currentEditor || !onSlashTrigger) return;
    let match = focusedRef.current
      ? findSlashTrigger(currentEditor.getSelection())
      : null;
    if (!match) dismissedSlashRef.current = null;
    const dismissed = dismissedSlashRef.current;
    if (
      match &&
      dismissed &&
      dismissed.node === match.range.startContainer &&
      dismissed.offset === match.range.startOffset
    ) {
      match = null;
    }
    if (!match && !slashRef.current) return;
    slashRef.current = match;
    onSlashTrigger(
      match
        ? {
            character: match.character,
            query: match.query,
            rect: match.range.getBoundingClientRect(),
          }
        : null,
    );
  }, []);

  const closeSlashTrigger = useCallback(() => {
    if (!slashRef.current) return;
    slashRef.current = null;
    propsRef.current.onSlashTrigger?.(null);
  }, []);

  const closeEmojiPicker = useCallback(() => {
    emojiRef.current = null;
    if (emojiPickerRef.current) setEmojiPicker(null);
  }, [setEmojiPicker]);

  const insertEmoji = useCallback(
    (entry: EmojiEntry, match: EmojiTriggerMatch | null = emojiRef.current) => {
      const currentEditor = editorRef.current;
      if (!currentEditor || !match) return false;
      currentEditor.focus();
      currentEditor.setSelection(match.range);
      currentEditor.insertPlainText(entry.char, false);
      dirtyRef.current = true;
      closeEmojiPicker();
      return true;
    },
    [closeEmojiPicker],
  );

  const updateEmojiTrigger = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;
    let match = focusedRef.current
      ? findEmojiTrigger(currentEditor.getSelection())
      : null;
    if (!match) dismissedEmojiRef.current = null;
    const dismissed = dismissedEmojiRef.current;
    if (
      match &&
      dismissed &&
      dismissed.node === match.range.startContainer &&
      dismissed.offset === match.range.startOffset
    ) {
      match = null;
    }
    if (match?.closed) {
      // ":name:" typed out in full becomes the emoji, as in chat apps.
      const entry = findEmojiByName(match.query);
      closeEmojiPicker();
      if (!entry) return;
      // Squire may still normalise the text it just inserted, so the match
      // is looked up again once it has settled.
      queueMicrotask(() => {
        const settled = editorRef.current
          ? findEmojiTrigger(editorRef.current.getSelection())
          : null;
        if (settled?.closed && findEmojiByName(settled.query) === entry) {
          insertEmoji(entry, settled);
        }
      });
      return;
    }
    const emoji = match ? searchEmoji(match.query) : [];
    if (!match || !emoji.length) {
      closeEmojiPicker();
      return;
    }
    const previous = emojiRef.current;
    emojiRef.current = match;
    const rect = match.range.getBoundingClientRect();
    const keepSelection =
      previous?.query === match.query && emojiPickerRef.current;
    setEmojiPicker({
      anchor: {
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        top: rect.top,
      },
      emoji,
      selectedIndex: keepSelection
        ? Math.min(emojiPickerRef.current?.selectedIndex ?? 0, emoji.length - 1)
        : 0,
    });
  }, [closeEmojiPicker, insertEmoji, setEmojiPicker]);

  const openColorPalette = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;
    const range = currentEditor.getSelection().cloneRange();
    const rect = range.collapsed
      ? currentEditor.getCursorPosition()
      : range.getBoundingClientRect();
    setToolbarPosition(null);
    setColorPalette({
      anchor: {
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        top: rect.top,
      },
      range,
      selectedIndex: 0,
    });
  }, [setColorPalette]);

  const applyTextColor = useCallback(
    (color: string | null) => {
      const currentEditor = editorRef.current;
      const palette = colorPaletteRef.current;
      setColorPalette(null);
      if (!currentEditor || !palette) return;
      currentEditor.focus();
      currentEditor.setSelection(palette.range);
      currentEditor.setTextColor(color);
      dirtyRef.current = true;
    },
    [setColorPalette],
  );

  const updateSelectionUi = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;
    setFormatState(readFormatState(currentEditor));
    const range = currentEditor.getSelection();
    if (
      !focusedRef.current ||
      range.collapsed ||
      !range.toString().trim() ||
      !rootRef.current?.contains(range.commonAncestorContainer)
    ) {
      setToolbarPosition(null);
      return;
    }
    const selectionRect = range.getBoundingClientRect();
    setToolbarPosition({
      bottom: selectionRect.bottom,
      centerX: selectionRect.left + selectionRect.width / 2,
      top: selectionRect.top,
    });
  }, []);

  const openLinkPanel = useCallback(() => {
    const currentEditor = editorRef.current;
    const root = rootRef.current;
    if (!currentEditor || !root) return;
    const range = currentEditor.getSelection().cloneRange();
    const link = closestWithin(range.startContainer, "a", root);
    if (link) range.selectNodeContents(link);
    setToolbarPosition(null);
    setLinkPanel({
      // A collapsed range has no box of its own; use the caret's.
      anchor: range.collapsed
        ? currentEditor.getCursorPosition()
        : range.getBoundingClientRect(),
      href: link?.getAttribute("href") ?? "",
      key: Date.now(),
      range,
    });
  }, []);

  // Open the link panel next to the text it edits, inside whatever part of
  // the composer is visible.
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    const panel = linkPanelRef.current;
    if (!linkPanel || !surface || !panel) {
      setLinkPanelPosition(null);
      return;
    }
    const surfaceRect = surface.getBoundingClientRect();
    const placed = placePopover({
      align: "start",
      anchor: linkPanel.anchor,
      bounds: visibleBounds(surface),
      size: { height: panel.offsetHeight, width: panel.offsetWidth },
    });
    setLinkPanelPosition({
      left: placed.left - surfaceRect.left,
      top: placed.top - surfaceRect.top,
    });
  }, [linkPanel]);

  const setExpanded = useCallback((value: boolean) => {
    expandedRef.current = value;
    setExpandedState(value);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Squire is uncontrolled; it mounts once with the initial content.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    // Plain-text Markdown (from a chat, notes app or terminal) pastes
    // formatted. Shift+paste keeps the text as typed. Registered before
    // Squire so it runs ahead of Squire's own capturing paste handler.
    let shiftDown = false;
    const trackShift = (event: KeyboardEvent) => {
      shiftDown = event.shiftKey;
    };
    const formatMarkdownPaste = (event: ClipboardEvent) => {
      const clipboard = event.clipboardData;
      if (event.defaultPrevented || !clipboard || shiftDown) return;
      if (clipboard.files.length) return;
      if (Array.from(clipboard.types).includes("text/html")) return;
      if (closestWithin(squire.getSelection().startContainer, "pre", root)) {
        return;
      }
      const html = markdownToHtml(clipboard.getData("text/plain"));
      if (!html) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      squire.insertHTML(html, true);
    };
    const resetShift = () => {
      shiftDown = false;
    };
    root.addEventListener("keydown", trackShift);
    root.addEventListener("keyup", trackShift);
    root.addEventListener("blur", resetShift);
    root.addEventListener("paste", formatMarkdownPaste, true);

    const squire = new EmailSquire(root, {
      addLinks: true,
      blockTag: "DIV",
      sanitizeToDOMFragment: (html: string) =>
        sanitizeEmailHtmlToFragment(html),
      willCutCopy: restoreOriginalImageSources,
      tagAttributes: {
        a: { rel: "noopener noreferrer", target: "_blank" },
      },
    });
    editorRef.current = squire;

    const exitEmptyQuote = (event: KeyboardEvent) => {
      if (
        !(event.target instanceof Node) ||
        !root.contains(event.target) ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        (event.key !== "Backspace" && event.key !== "Delete")
      ) {
        return;
      }
      const range = squire.getSelection();
      if (!range.collapsed) return;
      const block = closestWithin(
        range.startContainer,
        [...BLOCK_TAGS].join(","),
        root,
      );
      if (
        !block ||
        closestWithin(block, "table, ol, ul", root) ||
        block.textContent?.replace(/\u200B/gu, "").trim() ||
        block.querySelector(
          "img, hr, table, input, [contenteditable='false']",
        ) ||
        !closestWithin(block, "blockquote", root)
      ) {
        return;
      }
      event.preventDefault();
      squire.decreaseQuoteLevel(range);
    };
    // Run before Squire merges an empty line with its quoted neighbour.
    window.addEventListener("keydown", exitEmptyQuote, true);

    squire.setKeyHandler(`${MODIFIER_KEY}d`, null);
    squire.setKeyHandler(`${MODIFIER_KEY}k`, (_editor, event) => {
      event.preventDefault();
      openLinkPanel();
    });
    // Superhuman's formatting keys. ⌘⇧8 (bulleted list) and ⌘[ / ⌘] (outdent
    // and indent) are Squire's own and stay as they are.
    const strikethrough = (_editor: Squire, event: KeyboardEvent) => {
      event.preventDefault();
      toggleMark(squire, "strike");
    };
    squire.setKeyHandler(`${MODIFIER_KEY}Shift-x`, strikethrough);
    squire.setKeyHandler(`${MODIFIER_KEY}Shift-X`, strikethrough);
    squire.setKeyHandler(`${MODIFIER_KEY}Shift-7`, (_editor, event) => {
      event.preventDefault();
      if (readFormatState(squire).orderedList) squire.removeList();
      else squire.makeOrderedList();
    });
    squire.setKeyHandler(`${MODIFIER_KEY}Shift-9`, (_editor, event) => {
      event.preventDefault();
      if (readFormatState(squire).blockquote) squire.removeQuote();
      else squire.increaseQuoteLevel();
    });
    squire.setKeyHandler(`${MODIFIER_KEY}o`, (_editor, event) => {
      event.preventDefault();
      openColorPalette();
    });

    // Loading body and signature together lets Squire normalise both into
    // valid blocks before the signature is detached. A restored draft already
    // carries its signature container.
    squire.setHTML(initialHtml);
    if (signatureHtml && !findSignature(root)) {
      squire.setHTML(`${initialHtml}${signatureHtml}`);
    }
    const signature = findSignature(root);
    signatureRef.current = signature;
    setSignaturePresent(Boolean(signature));
    if (signature) {
      signatureTailRef.current = detachSignature(squire, root, signature);
    }

    const reconcileSignature = (direction: "undo" | "redo") => {
      const found = findSignature(root);
      if (found) {
        if (!signaturePresentRef.current) restoredSignaturesRef.current += 1;
        signatureRef.current = found;
        setSignaturePresent(true);
        if (!expandedRef.current) {
          signatureTailRef.current = detachSignature(squire, root, found);
        }
        return;
      }
      if (!signaturePresentRef.current) return;
      if (direction === "redo" && restoredSignaturesRef.current > 0) {
        restoredSignaturesRef.current -= 1;
        setSignaturePresent(false);
        return;
      }
      // The snapshot was taken while the signature was collapsed.
      const restored = signatureRef.current;
      if (expandedRef.current && restored) {
        attachSignature(squire, root, restored, signatureTailRef.current);
        signatureTailRef.current = [];
      }
    };

    const onInput = () => {
      if (!squire.isChangingHistory) {
        restoredSignaturesRef.current = 0;
        if (signaturePresentRef.current && expandedRef.current) {
          const found = findSignature(root);
          if (found) signatureRef.current = found;
          else setSignaturePresent(false);
        }
        markEdited();
      }
      updateEmptyState();
      updateSelectionUi();
      updateSlashTrigger();
      updateEmojiTrigger();
      resolveImages();
      emitState();
    };
    squire.onHistoryChange = (direction) => {
      reconcileSignature(direction);
      // Undoing every edit returns to the untouched draft.
      dirtyRef.current = serializeContent() !== baselineRef.current;
      onInput();
      propsRef.current.onHistoryChange?.(direction);
    };
    const onFocus = () => {
      focusedRef.current = true;
    };
    const onBlur = () => {
      focusedRef.current = false;
      setToolbarPosition(null);
      closeSlashTrigger();
      closeEmojiPicker();
      setColorPalette(null);
    };
    const onCursor = () => {
      setToolbarPosition(null);
      setColorPalette(null);
      setFormatState(readFormatState(squire));
      updateSlashTrigger();
      updateEmojiTrigger();
    };
    squire.addEventListener("input", onInput);
    squire.addEventListener("focus", onFocus);
    squire.addEventListener("blur", onBlur);
    squire.addEventListener("select", updateSelectionUi);
    squire.addEventListener("cursor", onCursor);
    squire.addEventListener("pathChange", updateSelectionUi);
    squire.addEventListener("willPaste", (event: Event) => {
      removeSignatureMarkers(
        (event as CustomEvent<{ fragment: DocumentFragment }>).detail.fragment,
      );
    });

    const interceptImageFiles = (event: ClipboardEvent | DragEvent) => {
      const transfer =
        "clipboardData" in event ? event.clipboardData : event.dataTransfer;
      const files = Array.from(transfer?.files ?? []).filter((file) =>
        file.type.startsWith("image/"),
      );
      const onImageFiles = propsRef.current.onImageFiles;
      if (!files.length || !onImageFiles) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onImageFiles(files);
    };
    const onClick = (event: MouseEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      const link = (event.target as Element | null)?.closest?.("a");
      if (!link) return;
      event.preventDefault();
      openSafeLink(link.getAttribute("href") ?? "");
    };
    root.addEventListener("paste", interceptImageFiles, true);
    root.addEventListener("drop", interceptImageFiles, true);
    root.addEventListener("click", onClick);

    // Window capture runs before Radix's document listener, so Escape closes
    // the snippet picker without closing the compose window.
    // Keys that confirm IME composition belong to the input method. Safari
    // reports the confirming Enter just after compositionend.
    let compositionEndedAt = 0;
    const onCompositionEnd = () => {
      compositionEndedAt = performance.now();
    };
    root.addEventListener("compositionend", onCompositionEnd);
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!root.contains(event.target)) return;
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        performance.now() - compositionEndedAt < 100
      ) {
        return;
      }
      if (colorPaletteRef.current && handleColorPaletteKey(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (emojiRef.current && handleEmojiKey(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const match = slashRef.current;
      if (!match) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismissedSlashRef.current = {
          node: match.range.startContainer,
          offset: match.range.startOffset,
        };
        closeSlashTrigger();
        return;
      }
      if (propsRef.current.onSlashKeyDown?.(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    // Keys for the emoji list: arrows move, Enter or Tab inserts, Escape
    // leaves the typed text as it is.
    const handleEmojiKey = (event: KeyboardEvent) => {
      const picker = emojiPickerRef.current;
      const match = emojiRef.current;
      if (!picker || !match) return false;
      if (event.altKey || event.ctrlKey || event.metaKey) return false;
      const count = picker.emoji.length;
      switch (event.key) {
        case "ArrowDown":
        case "ArrowUp": {
          const step = event.key === "ArrowDown" ? 1 : -1;
          setEmojiPicker({
            ...picker,
            selectedIndex: (picker.selectedIndex + step + count) % count,
          });
          return true;
        }
        case "Enter":
        case "Tab": {
          if (event.shiftKey) return false;
          const entry = picker.emoji[picker.selectedIndex];
          if (entry) insertEmoji(entry, match);
          return Boolean(entry);
        }
        case "Escape":
          dismissedEmojiRef.current = {
            node: match.range.startContainer,
            offset: match.range.startOffset,
          };
          closeEmojiPicker();
          return true;
        default:
          return false;
      }
    };
    // Keys for the colour palette: arrows move, Enter or a number picks,
    // Escape closes. Any other key closes it and goes on to the editor.
    const handleColorPaletteKey = (event: KeyboardEvent) => {
      const palette = colorPaletteRef.current;
      if (!palette) return false;
      const count = TEXT_COLORS.length;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        setColorPalette({
          ...palette,
          selectedIndex: (palette.selectedIndex + 1) % count,
        });
        return true;
      }
      if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        setColorPalette({
          ...palette,
          selectedIndex: (palette.selectedIndex - 1 + count) % count,
        });
        return true;
      }
      if (event.key === "Enter") {
        applyTextColor(TEXT_COLORS[palette.selectedIndex]?.value ?? null);
        return true;
      }
      const digit = /^[1-9]$/u.test(event.key) ? Number(event.key) : 0;
      if (digit && digit <= count && !event.metaKey && !event.ctrlKey) {
        applyTextColor(TEXT_COLORS[digit - 1]?.value ?? null);
        return true;
      }
      if (event.key === "Escape") {
        setColorPalette(null);
        squire.focus();
        squire.setSelection(palette.range);
        return true;
      }
      setColorPalette(null);
      return false;
    };
    window.addEventListener("keydown", onWindowKeyDown, true);

    baselineRef.current = serializeContent();
    updateEmptyState();
    resolveImages();
    if (autofocus) {
      squire.focus();
      squire.moveCursorToEnd();
    }
    setEditor(squire);
    emitState();

    return () => {
      window.removeEventListener("keydown", onWindowKeyDown, true);
      window.removeEventListener("keydown", exitEmptyQuote, true);
      root.removeEventListener("keydown", trackShift);
      root.removeEventListener("keyup", trackShift);
      root.removeEventListener("blur", resetShift);
      root.removeEventListener("paste", interceptImageFiles, true);
      root.removeEventListener("paste", formatMarkdownPaste, true);
      root.removeEventListener("drop", interceptImageFiles, true);
      root.removeEventListener("click", onClick);
      root.removeEventListener("compositionend", onCompositionEnd);
      squire.destroy();
      editorRef.current = null;
      setEditor(null);
    };
  }, []);

  // Show or hide the signature to match the toggle.
  useLayoutEffect(() => {
    const root = rootRef.current;
    const signature = signatureRef.current;
    const body = squireBodyRef.current;
    const toggle = preservedToggleRef.current;
    if (!editor || !root || !signature || !body || !toggle) return;
    const inRoot = root.contains(signature);
    if (signatureExpanded && !inRoot) {
      attachSignature(editor, root, signature, signatureTailRef.current);
      signatureTailRef.current = [];
    } else if (!signatureExpanded && inRoot) {
      const selection = editor.getSelection().startContainer;
      const selectionLeavesRoot =
        signature.contains(selection) ||
        Boolean(
          signature.compareDocumentPosition(selection) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        );
      signatureTailRef.current = detachSignature(editor, root, signature);
      if (selectionLeavesRoot) editor.moveCursorToEnd();
    }

    // Keep UI outside Squire's serialized and undoable document while
    // visually anchoring it in the space reserved above the signature.
    const positionToggle = () => {
      if (!signatureExpanded) {
        toggle.style.removeProperty("top");
        return;
      }
      // History changes and account switches can replace the signature node
      // without changing the expanded state that owns this observer.
      const currentSignature = signatureRef.current;
      if (!currentSignature || !root.contains(currentSignature)) return;
      const signatureTop = currentSignature.getBoundingClientRect().top;
      const bodyTop = body.getBoundingClientRect().top;
      const toggleHeight = toggle.getBoundingClientRect().height;
      toggle.style.top = `${signatureTop - bodyTop - toggleHeight}px`;
    };
    positionToggle();
    updateEmptyState();

    if (!signatureExpanded) return;
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(positionToggle);
    resizeObserver?.observe(root);
    window.addEventListener("resize", positionToggle);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", positionToggle);
    };
  }, [editor, signatureExpanded, updateEmptyState]);

  const activeBlocks = useMemo(() => {
    const blocks: ActivePreservedBlock[] = [];
    if (signaturePresent) blocks.push({ id: "signature", kind: "signature" });
    if (quoteBlock) blocks.push({ id: quoteBlock.id, kind: "quote" });
    return blocks;
  }, [quoteBlock, signaturePresent]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        editorRef.current?.focus();
      },
      getSelectedText: () => editorRef.current?.getSelectedText() ?? "",
      getBodyText: () => {
        const root = rootRef.current;
        if (!root) return "";
        return fragmentToText(
          bodyRange(root, signatureRef.current).cloneContents(),
        );
      },
      captureSelection: () => {
        const currentEditor = editorRef.current;
        const root = rootRef.current;
        if (!currentEditor || !root) return null;
        const range = currentEditor.getSelection();
        if (range.collapsed || !root.contains(range.commonAncestorContainer))
          return null;
        const text = currentEditor.getSelectedText().trim();
        return text ? { text, range: range.cloneRange() } : null;
      },
      replaceSelection: (selection, html) => {
        const currentEditor = editorRef.current;
        const root = rootRef.current;
        const { range } = selection;
        if (
          !currentEditor ||
          !root ||
          !html ||
          !root.contains(range.startContainer) ||
          !root.contains(range.endContainer)
        )
          return false;
        currentEditor.focus();
        currentEditor.setSelection(range);
        currentEditor.insertHTML(withoutSignatureMarkers(html));
        dirtyRef.current = true;
        return true;
      },
      replaceBody: (html) => {
        const currentEditor = editorRef.current;
        const root = rootRef.current;
        if (!currentEditor || !root) return false;
        currentEditor.focus();
        const range = bodyRange(root, signatureRef.current);
        currentEditor.setSelection(range);
        if (html) {
          currentEditor.insertHTML(withoutSignatureMarkers(html));
        } else {
          currentEditor.saveEditUndoState();
          currentEditor.modifyDocument(() => {
            range.deleteContents();
            ensureBlock(currentEditor, root);
          });
          emitState();
        }
        dirtyRef.current = true;
        return true;
      },
      getValue: readValue,
      getLeadingHtml: () => {
        const block = findLeadingBlock(rootRef.current, signatureRef.current);
        return block instanceof Element
          ? block.outerHTML
          : (block?.textContent ?? "");
      },
      isChangingHistory: () => Boolean(editorRef.current?.isChangingHistory),
      removeLeadingLine: (text) => {
        const currentEditor = editorRef.current;
        const root = rootRef.current;
        const line = normalizeLineText(text);
        if (!currentEditor || !root || !line) return false;
        const first = findLeadingBlock(root, signatureRef.current);
        if (!first || normalizeLineText(first.textContent) !== line)
          return false;
        const next = first.nextSibling;
        const blankBelow =
          next instanceof HTMLElement &&
          next !== signatureRef.current &&
          !normalizeLineText(next.textContent) &&
          !next.querySelector("img");
        currentEditor.editAsUndoStep(() => {
          first.remove();
          if (blankBelow) next.remove();
          ensureBlock(currentEditor, root);
        });
        dirtyRef.current = true;
        updateEmptyState();
        emitState();
        return true;
      },
      insertHtml: (html) => {
        const currentEditor = editorRef.current;
        if (!currentEditor || !html) return false;
        currentEditor.focus();
        currentEditor.insertHTML(withoutSignatureMarkers(html));
        dirtyRef.current = true;
        return true;
      },
      insertText: (text) => {
        const currentEditor = editorRef.current;
        if (!currentEditor || !text) return false;
        currentEditor.focus();
        currentEditor.insertPlainText(text, false);
        dirtyRef.current = true;
        return true;
      },
      insertQuote: (text) => {
        const currentEditor = editorRef.current;
        const root = rootRef.current;
        if (!currentEditor || !root || !text.trim()) return false;
        currentEditor.focus();
        const block = closestWithin(
          currentEditor.getSelection().startContainer,
          [...BLOCK_TAGS].join(","),
          root,
        );
        // Squire merges the first inserted block into the caret's line, so a
        // line with text needs an empty one in front to keep the quote apart.
        const lead = block?.textContent?.trim() ? "<div><br></div>" : "";
        const lines = text
          .trim()
          .split(/\r?\n/u)
          .map((line) => `<div>${escapeHtml(line) || "<br>"}</div>`)
          .join("");
        currentEditor.insertHTML(
          `${lead}<blockquote>${lines}</blockquote><div><br></div>`,
        );
        dirtyRef.current = true;
        return true;
      },
      insertInlineImage: ({ alt, contentId, previewUrl }) => {
        const currentEditor = editorRef.current;
        if (!currentEditor) return false;
        currentEditor.focus();
        currentEditor.insertImage(previewUrl, {
          alt,
          "data-content-id": contentId,
          title: alt,
        });
        dirtyRef.current = true;
        return true;
      },
      removeInlineImage: (contentId) => {
        const currentEditor = editorRef.current;
        const root = rootRef.current;
        if (!currentEditor || !root) return false;
        const images = [
          ...root.querySelectorAll("img[data-content-id]"),
          ...(signatureRef.current?.querySelectorAll("img[data-content-id]") ??
            []),
        ].filter(
          (image) => image.getAttribute("data-content-id") === contentId,
        );
        if (!images.length) return false;
        currentEditor.saveEditUndoState();
        currentEditor.modifyDocument(() => {
          for (const image of images) image.remove();
        });
        dirtyRef.current = true;
        emitState();
        return true;
      },
      replaceSignature: (html) => {
        const currentEditor = editorRef.current;
        const root = rootRef.current;
        if (!currentEditor || !root) return false;
        const containerHtml = html ? prepareEmailBodySignatureHtml(html) : null;
        const next = containerHtml
          ? (sanitizeEmailHtmlToFragment(containerHtml)
              .firstElementChild as HTMLElement | null)
          : null;
        const current = signaturePresentRef.current
          ? signatureRef.current
          : null;
        if (!current && !next) return false;
        // A collapsed signature is held outside the document; swapping the
        // reference is enough until it is shown.
        const inRoot = Boolean(current && root.contains(current));
        if (inRoot || (next && expandedRef.current)) {
          currentEditor.saveEditUndoState();
          currentEditor.modifyDocument(() => {
            if (current && inRoot) {
              if (next) current.replaceWith(next);
              else current.remove();
            } else if (next) {
              root.append(next);
            }
            ensureBlock(currentEditor, root);
          });
        }
        signatureRef.current = next;
        setSignaturePresent(Boolean(next));
        dirtyRef.current = true;
        updateEmptyState();
        resolveImages();
        emitState();
        return true;
      },
      prependHtml: (html) => {
        const currentEditor = editorRef.current;
        const root = rootRef.current;
        if (!currentEditor || !root || !html) return false;
        const fragment = sanitizeEmailHtmlToFragment(
          withoutSignatureMarkers(html),
        );
        if (!fragment.childNodes.length) return false;
        currentEditor.focus();
        // The caret goes back to where the message starts, below the
        // inserted lines.
        const messageStart = root.firstChild;
        currentEditor.editAsUndoStep(() => {
          root.insertBefore(fragment, messageStart);
          ensureBlock(currentEditor, root);
        });
        const caret = document.createRange();
        if (
          messageStart &&
          root.contains(messageStart) &&
          messageStart !== signatureRef.current
        ) {
          caret.setStart(messageStart, 0);
        } else {
          caret.selectNodeContents(root);
          caret.collapse(false);
        }
        caret.collapse(true);
        currentEditor.setSelection(caret);
        dirtyRef.current = true;
        updateEmptyState();
        emitState();
        return true;
      },
      replaceSlashTrigger: (html) => {
        const currentEditor = editorRef.current;
        if (!currentEditor) return false;
        const match =
          slashRef.current ?? findSlashTrigger(currentEditor.getSelection());
        if (!match) return false;
        currentEditor.focus();
        currentEditor.setSelection(match.range);
        dirtyRef.current = true;
        if (html) {
          currentEditor.insertHTML(withoutSignatureMarkers(html));
        } else {
          currentEditor.saveEditUndoState();
          currentEditor.modifyDocument(() => match.range.deleteContents());
          currentEditor.setSelection(match.range);
          emitState();
        }
        closeSlashTrigger();
        return true;
      },
    }),
    [
      closeSlashTrigger,
      emitState,
      readValue,
      resolveImages,
      setSignaturePresent,
      updateEmptyState,
    ],
  );

  return (
    <div
      className={styles.surface}
      data-email-editor-root
      data-email-editor-appearance={appearance}
      ref={surfaceRef}
    >
      <div
        className={styles.editor}
        onScroll={() => {
          updateSelectionUi();
          updateSlashTrigger();
        }}
      >
        <div
          className={styles.squireBody}
          data-email-signature-expanded={signatureExpanded || undefined}
          ref={squireBodyRef}
        >
          <div
            aria-label="Email message"
            aria-multiline="true"
            className={styles.squireContent}
            data-email-editor-content=""
            dir="auto"
            ref={rootRef}
            role="textbox"
            style={
              {
                "--email-editor-placeholder": JSON.stringify(placeholder),
              } as CSSProperties
            }
            tabIndex={0}
          />
          {activeBlocks.length > 0 && (
            <div
              className={`${styles.squirePreserved} ${
                signatureExpanded ? styles.signatureToggle : ""
              }`}
              ref={preservedToggleRef}
            >
              <PreservedBlocksToggle
                blocks={activeBlocks}
                expanded={expanded}
                onToggle={() => setExpanded(!expandedRef.current)}
              />
            </div>
          )}
          {quoteBlock && (
            <div className={styles.squirePreserved}>
              <div data-email-preserved-kind="quote">
                {expanded && (
                  <QuotePreview previewHtml={quoteBlock.previewHtml} />
                )}
              </div>
            </div>
          )}
          <div
            aria-hidden="true"
            className={styles.squireFiller}
            onMouseDown={(event) => {
              if (event.button !== 0 || !editor) return;
              event.preventDefault();
              editor.focus();
              editor.moveCursorToEnd();
            }}
          />
        </div>
      </div>

      {editor && toolbarPosition && (
        <SelectionToolbar
          editor={editor}
          onLink={openLinkPanel}
          onTextColor={openColorPalette}
          position={toolbarPosition}
          state={formatState}
        />
      )}

      {editor && emojiPicker && (
        <EmojiPicker
          anchor={emojiPicker.anchor}
          emoji={emojiPicker.emoji}
          onSelect={(entry) => insertEmoji(entry)}
          selectedIndex={emojiPicker.selectedIndex}
        />
      )}

      {editor && colorPalette && (
        <ColorPalette
          anchor={colorPalette.anchor}
          onSelect={applyTextColor}
          selectedIndex={colorPalette.selectedIndex}
        />
      )}

      {editor && linkPanel && (
        <div
          className={styles.linkPanelAnchor}
          ref={linkPanelRef}
          style={{
            left: linkPanelPosition?.left ?? 0,
            top: linkPanelPosition?.top ?? 0,
            visibility: linkPanelPosition ? undefined : "hidden",
          }}
        >
          <LinkPanel
            initialHref={linkPanel.href}
            key={linkPanel.key}
            onApply={(href) => {
              editor.focus();
              editor.setSelection(linkPanel.range);
              if (linkPanel.range.collapsed) {
                editor.insertHTML(
                  `<a href="${escapeHtml(href)}">${escapeHtml(href)}</a>`,
                );
              } else {
                editor.makeLink(href, {
                  rel: "noopener noreferrer",
                  target: "_blank",
                });
              }
              setLinkPanel(null);
            }}
            onCancel={() => {
              setLinkPanel(null);
              editor.focus();
              editor.setSelection(linkPanel.range);
            }}
            onRemove={() => {
              editor.focus();
              editor.setSelection(linkPanel.range);
              editor.removeLink();
              setLinkPanel(null);
            }}
          />
        </div>
      )}
    </div>
  );
});

// Only a top-level container is the composer's own signature; markers nested
// in quoted or forwarded content belong to someone else.
function findSignature(root: HTMLElement) {
  const containers = root.querySelectorAll<HTMLElement>(
    `:scope > [${SIGNATURE_CONTAINER_ATTRIBUTE}]`,
  );
  return containers.item(containers.length - 1) ?? null;
}

// Takes the signature out of the editable root, together with anything typed
// below it. Blank lines after it (Squire adds one to type into) are dropped.
function detachSignature(
  editor: Squire,
  root: HTMLElement,
  signature: HTMLElement,
) {
  const tail: Node[] = [];
  editor.modifyDocument(() => {
    let node = signature.nextSibling;
    while (node) {
      const next = node.nextSibling;
      node.parentNode?.removeChild(node);
      if (!isBlank(node)) tail.push(node);
      node = next;
    }
    signature.remove();
    ensureBlock(editor, root);
  });
  return tail;
}

function attachSignature(
  editor: Squire,
  root: HTMLElement,
  signature: HTMLElement,
  tail: Node[],
) {
  editor.modifyDocument(() => root.append(signature, ...tail));
}

// The message the user writes: everything above a shown signature. A collapsed
// signature is already outside the root.
function bodyRange(root: HTMLElement, signature: HTMLElement | null) {
  const range = document.createRange();
  range.selectNodeContents(root);
  if (signature && signature.parentNode === root) range.setEndBefore(signature);
  return range;
}

// Block boundaries and line breaks become newlines, as the user sees them.
function fragmentToText(fragment: DocumentFragment) {
  let text = "";
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.textContent ?? "";
      return;
    }
    if (node.nodeName === "BR") {
      text += "\n";
      return;
    }
    for (const child of node.childNodes) walk(child);
    if (BLOCK_TAGS.has(node.nodeName) && !text.endsWith("\n")) text += "\n";
  };
  walk(fragment);
  return text
    .replace(/\u00a0/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function isBlank(node: Node) {
  if (!(node instanceof Element)) return !node.textContent?.trim();
  return !node.textContent?.trim() && !node.querySelector("img, hr, table");
}

// Only the composer creates signature containers; pasted or inserted ones
// would otherwise hide under the collapsed signature toggle.
function removeSignatureMarkers(parent: ParentNode) {
  for (const element of parent.querySelectorAll(
    `[${SIGNATURE_CONTAINER_ATTRIBUTE}]`,
  )) {
    element.removeAttribute(SIGNATURE_CONTAINER_ATTRIBUTE);
  }
}

function withoutSignatureMarkers(html: string) {
  const template = document.createElement("template");
  template.innerHTML = html;
  removeSignatureMarkers(template.content);
  return template.innerHTML;
}

// Squire needs at least one block to place the caret in.
function ensureBlock(editor: Squire, root: HTMLElement) {
  if (!root.firstElementChild) root.append(editor.createDefaultBlock());
}

function closestWithin(node: Node, selector: string, root: HTMLElement) {
  const element = node instanceof Element ? node : node.parentElement;
  const match = element?.closest(selector);
  return match && root.contains(match) ? match : null;
}

const markdown = new Marked({ gfm: true, breaks: true, async: false });
const MARKDOWN_SYNTAX =
  /^ {0,3}(?:#{1,6}\s|>|[-*+]\s+\S|\d{1,9}[.)]\s+\S|```|~~~)|\*\*[^*\n]+\*\*|__[^_\n]+__|(?<![\w*])\*[^*\s][^*\n]*\*(?![\w*])|~~[^~\n]+~~|\[[^\]\n]+\]\(\S|`[^`\n]+`/mu;

// Text without Markdown syntax goes through Squire's own plain-text paste,
// which keeps its line handling and link detection.
function markdownToHtml(text: string) {
  if (!MARKDOWN_SYNTAX.test(text)) return null;
  return markdown.parse(text) as string;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/"/gu, "&quot;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

const BLOCK_TAGS = new Set([
  "BLOCKQUOTE",
  "DIV",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "LI",
  "P",
  "PRE",
  "TD",
  "TH",
]);

// Squire keeps a <br> after a block's last text so the cursor has somewhere
// to sit. Browsers don't draw it, but mail clients can show it as a blank
// line. Blank lines of their own are separate blocks, so they are kept.
function removePlaceholderBreaks(parent: ParentNode) {
  for (const br of parent.querySelectorAll("br")) {
    const previous = br.previousSibling;
    if (previous && previous.nodeName !== "BR" && endsBlock(br)) br.remove();
  }
}

function endsBlock(node: Node) {
  let current: Node | null = node;
  while (current && !current.nextSibling) {
    current = current.parentNode;
    if (!current || BLOCK_TAGS.has(current.nodeName)) return true;
  }
  return false;
}

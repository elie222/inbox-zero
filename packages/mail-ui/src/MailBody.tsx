import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { MessageAttachmentDescriptor } from "@inboxzero/mail-core/messages";
import type { MailUiHost } from "./host";
import { prepareInlineImages } from "./prepare-inline-images";
import { linkifyPlainText } from "./linkify";
import { sanitizeMailHtml } from "./sanitize-html";

const SANS_FONT_STACK = `ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`;
const BODY_TYPE = { fontSize: "14.5px", lineHeight: 1.65 } as const;

export const EMAIL_DOCUMENT_MARKER = "inbox-zero-email-document";

/**
 * Set by the host on an ancestor while it has something highlighted in the
 * conversation (a suggested reply, a link, a date). Enter and F inside a
 * message then go to the host instead of replying or forwarding.
 */
export const READER_CLAIMS_KEYS_ATTRIBUTE = "data-reader-claims-keys";

export type MailPlainTextSegment =
  | { type: "text"; text: string }
  | { type: "link"; text: string; href: string };

export type MailHtmlFrameCallbacks = {
  onForwardMessage?: () => void;
  /** Gets the text selected in the message when the reply should quote it. */
  onReplyMessage?: (quote?: string) => void;
  onNavigateMessage?: (direction: -1 | 1) => void;
  onFocusMessage?: () => void;
};

type MailHtmlFrameStrings = Partial<{
  preview: string;
  preparingPreview: string;
}>;

type MailHtmlDocument = {
  srcDoc: string;
  documentKey: string;
};

export function MailMessageBody({
  html,
  text,
  messageId,
  accountId,
  attachments = [],
  loadAttachment,
  isDarkMode = false,
  imageProxyBaseUrl = null,
  imageProxyOrigin = null,
  allowRemoteImages = false,
  strings,
}: {
  html?: string | null;
  text?: string | null;
  messageId: string;
  accountId?: string;
  attachments?: MessageAttachmentDescriptor[];
  loadAttachment?: MailUiHost["loadAttachment"];
  isDarkMode?: boolean;
  imageProxyBaseUrl?: string | null;
  imageProxyOrigin?: string | null;
  allowRemoteImages?: boolean;
  strings?: MailHtmlFrameStrings;
}) {
  const sanitizedHtml = useMemo(
    () => (html ? sanitizeMailHtml(html) : ""),
    [html],
  );
  const attachmentIds = JSON.stringify(
    attachments.filter((attachment) => attachment.inline),
  );
  const sourceKey = JSON.stringify([
    accountId,
    messageId,
    sanitizedHtml,
    attachmentIds,
  ]);
  const [prepared, setPrepared] = useState<{
    key: string;
    html: string;
  } | null>(null);
  const renderHtml =
    prepared?.key === sourceKey ? prepared.html : sanitizedHtml;

  useEffect(() => {
    if (!sanitizedHtml || !accountId || !loadAttachment) return;
    const controller = new AbortController();
    let objectUrls: string[] = [];
    prepareInlineImages({
      html: sanitizedHtml,
      attachments: JSON.parse(attachmentIds),
      loadAttachment: (attachmentId) =>
        loadAttachment({ accountId, messageId, attachmentId }),
      signal: controller.signal,
    }).then((result) => {
      if (controller.signal.aborted) {
        for (const url of result.objectUrls) URL.revokeObjectURL(url);
        return;
      }
      objectUrls = result.objectUrls;
      setPrepared({ key: sourceKey, html: result.html });
    });
    return () => {
      controller.abort();
      for (const url of objectUrls) URL.revokeObjectURL(url);
    };
  }, [
    accountId,
    messageId,
    sanitizedHtml,
    attachmentIds,
    sourceKey,
    loadAttachment,
  ]);

  const document = useMemo(() => {
    if (!renderHtml) return null;
    const applyDarkTheme = shouldApplyDarkMailTheme(renderHtml, isDarkMode);
    const documentKey = getMailHtmlDocumentKey(
      `${messageId}:${renderHtml}`,
      applyDarkTheme,
    );
    return {
      documentKey,
      isDarkMode: applyDarkTheme,
      srcDoc: buildMailHtmlDocument({
        html: renderHtml,
        isDarkMode: applyDarkTheme,
        imageProxyBaseUrl,
        imageProxyOrigin,
        documentKey,
        allowRemoteImages,
      }),
    };
  }, [
    allowRemoteImages,
    renderHtml,
    imageProxyBaseUrl,
    imageProxyOrigin,
    isDarkMode,
    messageId,
  ]);

  if (document) {
    return (
      <div className="relative min-w-0 overflow-x-hidden">
        <BufferedMailHtmlFrame
          callbacks={{}}
          documentKey={document.documentKey}
          isDarkMode={document.isDarkMode}
          srcDoc={document.srcDoc}
          strings={strings}
        />
      </div>
    );
  }

  return <MailPlainTextBody segments={linkifyPlainText(text ?? "")} />;
}

export function MailPlainTextBody({
  segments,
  className,
}: {
  segments: MailPlainTextSegment[];
  className?: string;
}) {
  return (
    <pre
      className={[
        "whitespace-pre-wrap font-sans text-foreground [overflow-wrap:anywhere]",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      style={BODY_TYPE}
    >
      {segments.map((segment, index) =>
        segment.type === "link" ? (
          <a
            className="text-primary underline underline-offset-2"
            href={segment.href}
            key={`${segment.href}-${index}`}
            rel="noopener noreferrer"
            target="_blank"
          >
            {segment.text}
          </a>
        ) : (
          <Fragment key={`${index}-${segment.text}`}>{segment.text}</Fragment>
        ),
      )}
    </pre>
  );
}

export function BufferedMailHtmlFrame({
  srcDoc,
  documentKey,
  isDarkMode,
  callbacks,
  strings,
}: MailHtmlDocument & {
  isDarkMode: boolean;
  callbacks: MailHtmlFrameCallbacks;
  strings?: MailHtmlFrameStrings;
}) {
  const [visibleDocument, setVisibleDocument] = useState<MailHtmlDocument>(
    () => ({
      srcDoc,
      documentKey,
    }),
  );
  const nextDocument = useMemo(
    () => ({ srcDoc, documentKey }),
    [srcDoc, documentKey],
  );
  const documents =
    visibleDocument.documentKey !== documentKey
      ? [visibleDocument, nextDocument]
      : [nextDocument];

  return (
    <div className="relative min-w-0">
      {documents.map((document, index) => (
        <MailHtmlFrame
          key={document.documentKey}
          document={document}
          pending={index > 0}
          isDarkMode={isDarkMode}
          onReady={setVisibleDocument}
          callbacks={callbacks}
          strings={strings}
        />
      ))}
    </div>
  );
}

export function buildMailHtmlDocument({
  html,
  isDarkMode,
  imageProxyBaseUrl,
  imageProxyOrigin,
  documentKey,
  allowRemoteImages = true,
  remoteImagesPending = false,
}: {
  html: string;
  isDarkMode: boolean;
  imageProxyBaseUrl: string | null;
  imageProxyOrigin: string | null;
  documentKey: string;
  allowRemoteImages?: boolean;
  /**
   * The html has not been through the image proxy yet. Remote images are
   * blocked and hidden until the proxied document replaces this one.
   */
  remoteImagesPending?: boolean;
}) {
  const styleAttributeCount = (html.match(/style=/gi) || []).length;
  const hasHeavyStyling = isDesignedHtmlEmail(html);

  const hasMinimalStyling =
    !hasHeavyStyling &&
    (html.includes("color:") ||
      html.includes("text-decoration") ||
      styleAttributeCount === 1);

  // cid: images can only paint as broken until their attachment downloads
  // and the html is rewritten to blob URLs, so they stay hidden until then.
  const defaultFontCss = hasHeavyStyling
    ? `
      :root {
        color-scheme: light;
        background-color: white;
      }
      body {
        background-color: white;
        font-family: ${SANS_FONT_STACK};
        overflow-wrap: anywhere;
      }
      table { max-width: 100% !important; overflow-x: auto; }
      img { max-width: 100% !important; height: auto; }
      img[src^="cid:" i] { visibility: hidden; }
  `
    : `
      :root {
        color-scheme: light;
        --foreground: 222.2 47.4% 11.2%;
        --muted-foreground: 215.4 16.3% 46.9%;
        --background: 0 0% 100%;
        background-color: hsl(var(--background));
      }

      .dark {
        color-scheme: dark;
        --foreground: 220 8% 92%;
        --muted-foreground: 220 5% 62%;
        --background: 220 7% 19%;
      }

      table { max-width: 100% !important; overflow-x: auto; }
      img { max-width: 100% !important; height: auto; }
      img[src^="cid:" i] { visibility: hidden; }

      body {
        font-family: ${SANS_FONT_STACK};
        overflow-wrap: anywhere;
      }
      body:not([style]):not([bgcolor]) {
        margin: 0;
        font-size: ${BODY_TYPE.fontSize};
        line-height: ${BODY_TYPE.lineHeight};
        color: hsl(var(--foreground));
        background-color: hsl(var(--background));
      }

      blockquote:not([style]), .gmail_quote:not([style]) {
        color: hsl(var(--muted-foreground));
        border-left: 3px solid hsl(var(--muted-foreground) / 0.2);
        margin: 0;
        padding-left: 1rem;
      }

      a {
        color: ${hasMinimalStyling ? "inherit" : "hsl(var(--foreground))"};
        text-decoration: underline;
      }

      .gmail_quote:not([style]), .gmail_quote:not([style]) * {
        color: hsl(var(--muted-foreground));
      }

      ${
        hasMinimalStyling
          ? `
      [style*="color"] {
        color: inherit !important;
      }
      `
          : ""
      }
  `;

  const imageSourceDirective = remoteImagesPending
    ? ""
    : getRemoteImageSourceDirective({
        html,
        imageProxyBaseUrl,
        imageProxyOrigin,
        allowRemoteImages,
      });
  const localImageSourceDirective = html.includes("blob:")
    ? "data: blob:"
    : "data:";
  const imageSourceDirectives = [
    localImageSourceDirective,
    imageSourceDirective,
  ]
    .filter(Boolean)
    .join(" ");

  const contentSecurityPolicy = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `img-src ${imageSourceDirectives}`,
    "font-src 'none'",
    "media-src 'none'",
    "connect-src 'none'",
    "manifest-src 'none'",
    "prefetch-src 'none'",
    "worker-src 'none'",
    "child-src 'none'",
    "script-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");

  return buildStructuredMailHtmlDocument({
    html,
    isDarkMode,
    documentKey,
    contentSecurityPolicy,
    // Keeps the body's selection the active color while focus is in the
    // host, so a conversation-wide selection reads as one.
    defaultFontCss: `${defaultFontCss}\n::selection { background-color: Highlight; }${
      remoteImagesPending ? PENDING_REMOTE_IMAGE_CSS : ""
    }`,
    shouldDisableAuthoredDarkColorScheme: hasHeavyStyling,
  });
}

function getRemoteImageSourceDirective({
  html,
  imageProxyBaseUrl,
  imageProxyOrigin,
  allowRemoteImages,
}: {
  html: string;
  imageProxyBaseUrl: string | null;
  imageProxyOrigin: string | null;
  allowRemoteImages: boolean;
}) {
  if (imageProxyBaseUrl && imageProxyOrigin && html.includes(imageProxyBaseUrl))
    return imageProxyOrigin;
  return allowRemoteImages ? "https:" : "";
}

// A blocked remote image would paint as broken until the proxied document
// arrives; hiding it keeps its space without the broken-image icon.
const PENDING_REMOTE_IMAGE_CSS = `
      img:not([src^="data:" i]):not([src^="blob:" i]):not([src^="cid:" i]) {
        visibility: hidden;
      }`;

export function shouldApplyDarkMailTheme(html: string, isDarkMode: boolean) {
  return isDarkMode && !isDesignedHtmlEmail(html);
}

export function getMailHtmlDocumentKey(html: string, isDarkMode: boolean) {
  const source = `${isDarkMode ? "1" : "0"}:${html}`;
  let hash = 2_166_136_261;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `${source.length}-${(hash >>> 0).toString(36)}`;
}

function MailHtmlFrame({
  document,
  pending,
  isDarkMode,
  onReady,
  callbacks,
  strings,
}: {
  document: MailHtmlDocument;
  pending: boolean;
  isDarkMode: boolean;
  onReady: (document: MailHtmlDocument) => void;
  callbacks: MailHtmlFrameCallbacks;
  strings?: MailHtmlFrameStrings;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const height = useMailHtmlFrame(
    iframeRef,
    document.srcDoc,
    document.documentKey,
    callbacks,
  );
  useLayoutEffect(() => {
    if (height) onReady(document);
  }, [document, height, onReady]);

  return (
    <iframe
      ref={iframeRef}
      srcDoc={document.srcDoc}
      // A selection in the host covering the frame would paint over it as one
      // solid block; the body's own selection highlights its text instead.
      className="min-h-0 w-full select-none"
      data-email-ready={height > 0}
      height={1}
      style={{
        height: height ? `${height}px` : undefined,
        position: pending ? "absolute" : undefined,
        top: pending ? 0 : undefined,
        visibility: pending ? "hidden" : undefined,
        colorScheme: isDarkMode ? "dark" : "light",
        // Designed HTML emails often set background-color: transparent on
        // <html>/<body> assuming a white canvas; without this, the dark card
        // bleeds through behind black text.
        backgroundColor: isDarkMode ? undefined : "white",
      }}
      aria-hidden={pending || undefined}
      title={
        pending
          ? (strings?.preparingPreview ?? "Preparing email content preview")
          : (strings?.preview ?? "Email content preview")
      }
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
    />
  );
}

function useMailHtmlFrame(
  iframeRef: React.RefObject<HTMLIFrameElement | null>,
  srcDoc: string,
  documentKey: string,
  callbacks: MailHtmlFrameCallbacks,
) {
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const [measurement, setMeasurement] = useState<{
    documentKey: string;
    height: number;
  }>();

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    let animationFrameId: number | undefined;
    let observedRoot: HTMLElement | null = null;
    let observedDocument: Document | null = null;

    const selectMessage = () => callbacksRef.current.onFocusMessage?.();
    const navigateMessage = (event: KeyboardEvent) => {
      const navigate = callbacksRef.current.onNavigateMessage;
      const reply = callbacksRef.current.onReplyMessage;
      const forward = callbacksRef.current.onForwardMessage;
      const key = event.key.toLowerCase();
      const isNavigationKey = ["ArrowUp", "ArrowDown"].includes(event.key);
      const handlesKey =
        (event.key === "Enter" && Boolean(reply)) ||
        (key === "f" && Boolean(forward)) ||
        (isNavigationKey && Boolean(navigate));
      if (event.defaultPrevented || event.isComposing) return;
      if (
        (event.key === "Enter" || key === "f") &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        iframe.closest(`[${READER_CLAIMS_KEYS_ATTRIBUTE}]`)
      ) {
        event.preventDefault();
        forwardShortcut(event);
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target?.closest?.(
          'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
        )
      )
        return;
      const isSelectAll =
        (event.ctrlKey || event.metaKey) && key === "a" && !event.altKey;
      // The host may select the whole conversation rather than this body.
      if (isSelectAll) {
        forwardShortcut(event);
        return;
      }
      if (event.key === "Enter" && target?.closest?.("a, button")) return;
      const hasModifier =
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
      const selection = observedDocument?.getSelection();
      if (selection && !selection.isCollapsed) {
        const quote = selection.toString().trim();
        if (event.key === "Enter" && !hasModifier && reply && quote) {
          event.preventDefault();
          reply(quote);
        }
        return;
      }
      // Modified keys are host shortcuts (Shift+T, ?, Cmd+K); unbound ones keep
      // their default. Shift+Arrow stays here to extend the text selection.
      if (hasModifier) {
        if (!isNavigationKey) forwardShortcut(event);
        return;
      }
      if (!handlesKey) {
        forwardShortcut(event);
        return;
      }
      event.preventDefault();
      if (event.key === "Enter") reply?.();
      else if (key === "f") forward?.();
      else navigate?.(event.key === "ArrowUp" ? -1 : 1);
    };
    const forwardShortcut = (event: KeyboardEvent) => {
      const forwarded = new KeyboardEvent(event.type, {
        key: event.key,
        code: event.code,
        location: event.location,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        isComposing: event.isComposing,
        repeat: event.repeat,
        bubbles: true,
        cancelable: true,
      });
      if (!iframe.dispatchEvent(forwarded)) event.preventDefault();
    };
    const stopObservingDocument = () => {
      observedDocument?.removeEventListener("keydown", navigateMessage);
      observedDocument?.removeEventListener("keyup", forwardShortcut);
      observedDocument?.removeEventListener("pointerdown", selectMessage);
      observedDocument?.removeEventListener("focusin", selectMessage);
    };

    const updateHeight = () => {
      const iframeDocument = iframe.contentDocument;
      if (!iframeDocument) return;
      const { body, documentElement } = iframeDocument;
      if (!body || !documentElement) return;

      // scrollHeight rounds to the nearest pixel, so a fractional content
      // height can come out a pixel short and leave the frame scrollable.
      const newHeight = Math.max(
        documentElement.scrollHeight,
        body.scrollHeight,
        Math.ceil(documentElement.getBoundingClientRect().height),
      );
      if (newHeight) setMeasurement({ documentKey, height: newHeight });
    };

    const resizeObserver = new ResizeObserver(updateHeight);

    const observeDocument = () => {
      if (iframe.srcdoc !== srcDoc) return false;
      const iframeDocument = iframe.contentDocument;
      if (!iframeDocument) return false;
      const marker = iframeDocument.querySelector(
        `meta[name="${EMAIL_DOCUMENT_MARKER}"]`,
      );
      if (marker?.getAttribute("content") !== documentKey) return false;
      const { body, documentElement: root } = iframeDocument;
      if (!body || !root) return false;
      if (root === observedRoot) return true;

      resizeObserver.disconnect();
      stopObservingDocument();
      observedDocument = iframeDocument;
      observedDocument.addEventListener("keydown", navigateMessage);
      observedDocument.addEventListener("keyup", forwardShortcut);
      observedDocument.addEventListener("pointerdown", selectMessage);
      observedDocument.addEventListener("focusin", selectMessage);
      observedRoot = root;
      updateHeight();
      resizeObserver.observe(root);
      resizeObserver.observe(body);
      return true;
    };

    const stopWatchingForDocument = () => {
      if (animationFrameId === undefined) return;
      cancelAnimationFrame(animationFrameId);
      animationFrameId = undefined;
    };

    const watchForDocument = () => {
      if (observeDocument()) {
        animationFrameId = undefined;
        return;
      }
      animationFrameId = requestAnimationFrame(watchForDocument);
    };

    const onLoad = () => {
      if (!observeDocument()) return;
      updateHeight();
      stopWatchingForDocument();
    };

    iframe.addEventListener("load", onLoad);
    if (!observeDocument()) {
      animationFrameId = requestAnimationFrame(watchForDocument);
    }

    return () => {
      iframe.removeEventListener("load", onLoad);
      stopWatchingForDocument();
      resizeObserver.disconnect();
      stopObservingDocument();
    };
  }, [iframeRef, srcDoc, documentKey]);

  return measurement?.documentKey === documentKey ? measurement.height : 0;
}

function isDesignedHtmlEmail(html: string) {
  const markup = html.toLowerCase();
  const styleAttributeCount = (markup.match(/style=/g) || []).length;
  return (
    markup.includes("bgcolor") ||
    markup.includes("background") ||
    markup.includes("<style") ||
    styleAttributeCount > 1 ||
    markup.includes("font-family") ||
    markup.includes("font-size")
  );
}

type StructuredMailHtmlDocumentInput = {
  html: string;
  isDarkMode: boolean;
  documentKey: string;
  contentSecurityPolicy: string;
  defaultFontCss: string;
  shouldDisableAuthoredDarkColorScheme: boolean;
};

function buildStructuredMailHtmlDocument({
  html,
  isDarkMode,
  documentKey,
  contentSecurityPolicy,
  defaultFontCss,
  shouldDisableAuthoredDarkColorScheme,
}: StructuredMailHtmlDocumentInput) {
  const mailDocument = new DOMParser().parseFromString(html || "", "text/html");

  if (shouldDisableAuthoredDarkColorScheme) {
    disableAuthoredDarkColorScheme(mailDocument);
  }

  prependMailDocumentHead(mailDocument, {
    documentKey,
    isDarkMode,
    contentSecurityPolicy,
    defaultFontCss,
  });
  applyDarkModeClass(mailDocument, isDarkMode);

  return `<!doctype html>
${mailDocument.documentElement.outerHTML}`;
}

function disableAuthoredDarkColorScheme(mailDocument: Document) {
  for (const stylesheet of mailDocument.querySelectorAll("style")) {
    stylesheet.textContent = (stylesheet.textContent ?? "").replace(
      /prefers-color-scheme\s*:\s*dark/gi,
      "prefers-color-scheme: inbox-zero-authored",
    );
  }
}

function prependMailDocumentHead(
  mailDocument: Document,
  {
    documentKey,
    isDarkMode,
    contentSecurityPolicy,
    defaultFontCss,
  }: {
    documentKey: string;
    isDarkMode: boolean;
    contentSecurityPolicy: string;
    defaultFontCss: string;
  },
) {
  const marker = mailDocument.createElement("meta");
  marker.name = EMAIL_DOCUMENT_MARKER;
  marker.content = documentKey;

  const colorScheme = mailDocument.createElement("meta");
  colorScheme.name = "color-scheme";
  colorScheme.content = isDarkMode ? "dark" : "light";

  const csp = mailDocument.createElement("meta");
  csp.httpEquiv = "Content-Security-Policy";
  csp.content = contentSecurityPolicy;

  const contentTypeOptions = mailDocument.createElement("meta");
  contentTypeOptions.httpEquiv = "X-Content-Type-Options";
  contentTypeOptions.content = "nosniff";

  const defaultStyles = mailDocument.createElement("style");
  defaultStyles.textContent = defaultFontCss;

  const base = mailDocument.createElement("base");
  base.target = "_blank";
  base.setAttribute("rel", "noopener noreferrer");

  mailDocument.head.prepend(
    marker,
    colorScheme,
    csp,
    contentTypeOptions,
    defaultStyles,
    base,
  );
}

function applyDarkModeClass(mailDocument: Document, isDarkMode: boolean) {
  if (!isDarkMode) return;

  mailDocument.documentElement.classList.add("dark");
  mailDocument.body.classList.add("dark");
}

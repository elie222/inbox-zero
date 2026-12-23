"use client";
import {
  createContext,
  useContext,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { LocalRevision } from "@inboxzero/mail-core/identities";
import { useConversationMembership } from "@/hooks/useThread";
import { AttachmentPreviewProvider } from "./AttachmentPreview";
import { createOpenedConversationAttachments } from "@/utils/attachments/opened-conversation";
const Context = createContext<
  ReturnType<typeof createOpenedConversationAttachments> | undefined
>(undefined);
const Downloads = createContext<ReturnType<typeof useDownloadOwner> | null>(
  null,
);

export function OpenedConversationAttachments({
  emailAccountId,
  threadId,
  partialRevision,
  messages,
  children,
  allowUncached = false,
}: {
  emailAccountId: string;
  threadId: string;
  partialRevision?: LocalRevision | null;
  messages: { id: string }[];
  children: ReactNode;
  allowUncached?: boolean;
}) {
  const session = useMemo(
    () =>
      createOpenedConversationAttachments(
        emailAccountId,
        threadId,
        allowUncached,
      ),
    [emailAccountId, threadId, allowUncached],
  );
  useLayoutEffect(() => {
    session.open();
    const connection = (
      navigator as Navigator & {
        connection?: EventTarget & { saveData?: boolean };
      }
    ).connection;
    const pause = () => {
      if (
        document.visibilityState !== "visible" ||
        navigator.onLine === false ||
        connection?.saveData
      )
        session.pause();
    };
    connection?.addEventListener("change", pause);
    document.addEventListener("visibilitychange", pause);
    window.addEventListener("offline", pause);
    return () => {
      connection?.removeEventListener("change", pause);
      document.removeEventListener("visibilitychange", pause);
      window.removeEventListener("offline", pause);
      session.close();
    };
  }, [session]);
  return (
    <Context.Provider value={session}>
      <AttachmentPreviewProvider key={`${emailAccountId}:${threadId}`}>
        <AttachmentDownloads
          messages={messages}
          partial={
            partialRevision === undefined
              ? undefined
              : { emailAccountId, threadId, revision: partialRevision }
          }
        >
          {children}
        </AttachmentDownloads>
      </AttachmentPreviewProvider>
    </Context.Provider>
  );
}
export function useOpenedConversationAttachments() {
  return useContext(Context);
}

type PartialConversation = {
  emailAccountId: string;
  threadId: string;
  revision: LocalRevision | null;
};

export function AttachmentDownloads({
  partial,
  children,
  messages,
}: {
  children: ReactNode;
  partial?: PartialConversation;
  messages: { id: string }[];
}) {
  const downloads = useDownloadOwner(messages, partial);
  return <Downloads.Provider value={downloads}>{children}</Downloads.Provider>;
}

export function useAttachmentDownloads() {
  const downloads = useContext(Downloads);
  if (!downloads) throw new Error("AttachmentDownloads provider is missing");
  return downloads;
}

function useDownloadOwner(
  messages: { id: string }[],
  partial?: PartialConversation,
) {
  const controllers = useRef(new Map<string, AbortController>());
  const [active, setActive] = useState(new Map<string, string>());
  useLayoutEffect(() => {
    const pending = controllers.current;
    return () => {
      for (const controller of pending.values()) controller.abort();
      pending.clear();
    };
  }, []);
  const finish = useCallback((id: string) => {
    controllers.current.delete(id);
    setActive((current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }, []);
  const missing = useMemo(() => {
    const ids = new Set(active.keys());
    if (ids.size) for (const message of messages) ids.delete(message.id);
    return ids;
  }, [active, messages]);
  const membership = useConversationMembership(
    partial?.emailAccountId ?? "",
    partial?.threadId ?? "",
    partial ? missing : undefined,
    partial?.revision ?? null,
  );
  useLayoutEffect(() => {
    // A sync can push an active message past the reader's loaded page.
    if (partial && !membership?.matchedMessageIds) return;
    for (const id of missing) {
      if (membership?.matchedMessageIds?.includes(id)) continue;
      controllers.current.get(id)?.abort();
      finish(id);
    }
  }, [missing, partial, membership, finish]);
  return {
    active,
    finish,
    start(messageId: string, attachmentId: string) {
      if (controllers.current.has(messageId)) return;
      const controller = new AbortController();
      controllers.current.set(messageId, controller);
      setActive((current) => new Map(current).set(messageId, attachmentId));
      return controller.signal;
    },
  };
}

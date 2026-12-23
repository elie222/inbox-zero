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
  messages,
  children,
  allowUncached = false,
}: {
  emailAccountId: string;
  threadId: string;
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
        <AttachmentDownloads messages={messages}>
          {children}
        </AttachmentDownloads>
      </AttachmentPreviewProvider>
    </Context.Provider>
  );
}
export function useOpenedConversationAttachments() {
  return useContext(Context);
}

export function AttachmentDownloads({
  children,
  messages,
}: {
  children: ReactNode;
  messages: { id: string }[];
}) {
  const downloads = useDownloadOwner(messages);
  return <Downloads.Provider value={downloads}>{children}</Downloads.Provider>;
}

export function useAttachmentDownloads() {
  const downloads = useContext(Downloads);
  if (!downloads) throw new Error("AttachmentDownloads provider is missing");
  return downloads;
}

function useDownloadOwner(messages: { id: string }[]) {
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
  useLayoutEffect(() => {
    for (const [id, controller] of controllers.current) {
      if (messages.some((message) => message.id === id)) continue;
      controller.abort();
      finish(id);
    }
  }, [messages, finish]);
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

"use client";
import {
  createContext,
  useContext,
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
  children,
  allowUncached = false,
}: {
  emailAccountId: string;
  threadId: string;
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
        <AttachmentDownloads>{children}</AttachmentDownloads>
      </AttachmentPreviewProvider>
    </Context.Provider>
  );
}
export function useOpenedConversationAttachments() {
  return useContext(Context);
}

export function AttachmentDownloads({ children }: { children: ReactNode }) {
  const downloads = useDownloadOwner();
  return <Downloads.Provider value={downloads}>{children}</Downloads.Provider>;
}

export function useAttachmentDownloads() {
  const downloads = useContext(Downloads);
  if (!downloads) throw new Error("AttachmentDownloads provider is missing");
  return downloads;
}

function useDownloadOwner() {
  const [active, setActive] = useState(new Map<string, string>());
  const controller = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const current = new AbortController();
    controller.current = current;
    return () => current.abort();
  }, []);
  return { active, controller, setActive };
}

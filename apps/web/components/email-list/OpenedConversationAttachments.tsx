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
import { useLingui } from "@lingui/react/macro";
import { draftDownloadReplaced } from "@/utils/mail-engine/compose-policy";
import { getDraftSessionMessageIds } from "@/utils/mail-engine/reply-drafts";
import { toastError } from "@/components/Toast";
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
  draftCopies,
  messages,
  children,
  allowUncached = false,
}: {
  emailAccountId: string;
  threadId: string;
  partialRevision?: LocalRevision | null;
  draftCopies?: string[][];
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
          emailAccountId={emailAccountId}
          draftCopies={draftCopies}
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
  emailAccountId,
  partial,
  children,
  draftCopies,
  messages,
}: {
  children: ReactNode;
  emailAccountId?: string;
  partial?: PartialConversation;
  draftCopies?: string[][];
  messages: { id: string }[];
}) {
  const downloads = useDownloadOwner(
    messages,
    emailAccountId,
    partial,
    draftCopies,
  );
  return <Downloads.Provider value={downloads}>{children}</Downloads.Provider>;
}

export function useAttachmentDownloads() {
  const downloads = useContext(Downloads);
  if (!downloads) throw new Error("AttachmentDownloads provider is missing");
  return downloads;
}

type Download = { controller: AbortController } & (
  | { status: "confirmed" }
  | {
      status: "checking";
      timer: ReturnType<typeof setTimeout>;
      save?: () => void;
    }
);

function useDownloadOwner(
  messages: { id: string }[],
  emailAccountId?: string,
  partial?: PartialConversation,
  draftCopies?: string[][],
) {
  const { t } = useLingui();
  const transfers = useRef(new Map<string, Download>());
  const [active, setActive] = useState(new Map<string, string>());
  useLayoutEffect(() => {
    const pending = transfers.current;
    return () => {
      for (const transfer of pending.values()) {
        if (transfer.status === "checking") clearTimeout(transfer.timer);
        transfer.controller.abort();
      }
      pending.clear();
    };
  }, []);
  const finish = useCallback((id: string) => {
    const transfer = transfers.current.get(id);
    if (transfer?.status === "checking") clearTimeout(transfer.timer);
    transfers.current.delete(id);
    setActive((current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }, []);
  const replaced = useMemo(() => {
    const ids = new Set<string>();
    if (!emailAccountId || !active.size) return ids;
    const available = new Set(messages.map((message) => message.id));
    for (const id of active.keys()) {
      const session = getDraftSessionMessageIds(emailAccountId, id);
      if (
        draftDownloadReplaced(id, session, available) ||
        draftCopies?.some(
          (copies) =>
            copies.includes(id) && draftDownloadReplaced(id, copies, available),
        )
      )
        ids.add(id);
    }
    return ids;
  }, [active, emailAccountId, messages, draftCopies]);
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
    for (const [id, transfer] of transfers.current) {
      const { controller } = transfer;
      if (replaced.has(id)) {
        controller.abort();
        finish(id);
        continue;
      }
      if (missing.has(id)) {
        if (partial && membership.status !== "ready") {
          if (transfer.status === "confirmed") {
            const timer = setTimeout(() => {
              controller.abort();
              finish(id);
              toastError({ description: t`Failed to download attachment` });
            }, 30_000);
            transfers.current.set(id, {
              status: "checking",
              controller,
              timer,
            });
          }
          continue;
        }
        if (!membership.data?.matchedMessageIds?.includes(id)) {
          controller.abort();
          finish(id);
          continue;
        }
      }
      if (transfer.status === "checking") {
        clearTimeout(transfer.timer);
        transfers.current.set(id, { controller, status: "confirmed" });
        if (transfer.save) {
          finish(id);
          transfer.save();
        }
      }
    }
  }, [
    missing,
    partial,
    membership.status,
    membership.data,
    finish,
    replaced,
    t,
  ]);
  return {
    active,
    complete(id: string, signal: AbortSignal, save: () => void) {
      const transfer = transfers.current.get(id);
      if (!transfer || signal.aborted || transfer.controller.signal !== signal)
        return;
      if (transfer.status === "checking") {
        transfer.save = save;
        return;
      }
      finish(id);
      save();
    },
    start(messageId: string, attachmentId: string) {
      if (transfers.current.has(messageId)) return;
      const controller = new AbortController();
      transfers.current.set(messageId, { controller, status: "confirmed" });
      setActive((current) => new Map(current).set(messageId, attachmentId));
      return controller.signal;
    },
  };
}

"use client";

import {
  type EmailAttachmentMetadata,
  EMAIL_INLINE_IMAGE_MIME_TYPES,
} from "@inboxzero/email-editor/core";
import {
  EmailEditor,
  type EmailEditorHandle,
  type EmailEditorSelection,
  type EmailEditorState,
} from "@inboxzero/email-editor/web";
import {
  ImageIcon,
  PaperclipIcon,
  PictureInPicture2Icon,
  SparklesIcon,
  TrashIcon,
} from "lucide-react";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useForm } from "react-hook-form";
import useSWR from "swr";
import { toast } from "sonner";
import type { GetEmailAccountsResponse } from "@/app/api/user/email-accounts/route";
import type { GetSignatureResponse } from "@/app/api/user/signature/route";
import type { GetSendAsResponse } from "@/app/api/user/send-as/route";
import { formatSendAsAddress, type SendAsAddress } from "@/utils/email/send-as";
import { ButtonLoader } from "@/components/Loading";
import { LoadingContent } from "@/components/LoadingContent";
import { Tooltip } from "@/components/Tooltip";
import { VoiceInput } from "@/components/voice/VoiceInput";
import { toastError, toastUndo } from "@/components/Toast";
import { getShortcutHint } from "@/lib/shortcuts/registry";
import { Button } from "@/components/ui/button";
import { getAccountScopedKey } from "@/utils/swr";
import { useEmailAccountFull } from "@/hooks/useEmailAccountFull";
import { useLocalReplyDraft } from "@/hooks/useLocalReplyDraft";
import {
  MailCoverageGate,
  useMailEngineDemand,
} from "@/utils/mail-engine/MailEngineHost";
import { useOptionalMailClient } from "@inboxzero/mail-react/MailEngineProvider";
import { getActiveMailClient } from "@/utils/mail-engine/active-client";
import {
  MAIL_SHORTCUT_SCOPES,
  SHORTCUT_DECLINED,
  type ShortcutHandler,
} from "@/lib/shortcuts/registry";
import {
  popOutDraftAndSearch,
  usePopOutOnRequest,
} from "@/components/email-list/pop-out-requests";
import { ShortcutsProvider } from "@/lib/shortcuts/ShortcutsProvider";
import { useShortcuts } from "@/lib/shortcuts/useShortcuts";
import { useAccount } from "@/providers/EmailAccountProvider";
import type { StoredReplyDraft } from "@/utils/mail-engine/reply-drafts";
import type {
  ReplyDraftIdentity,
  ReplyDraftMode,
} from "@/utils/mail-engine/reply-drafts";
import type { SendEmailBody } from "@/utils/types/mail";
import { cn } from "@/utils";
import {
  type ComposeRecipientField,
  findUnfinishedRecipientField,
  resolveComposeRecipientFields,
} from "./compose-recipients";
import { useReplyRecipientDefaults } from "./use-reply-recipient-defaults";
import { DeliveryOptions, type DeliveryOptionsHandle } from "./DeliveryOptions";
import { resolveRemoteImages } from "./resolve-remote-images";
import {
  type SnippetDraftDefaults,
  useComposeSnippets,
} from "./useComposeSnippets";
import {
  getReminderAfterSendTimeChange,
  parseDeliveryTimes,
} from "./delivery-times";
import { getReplyToEmailPayload } from "./reply-to-email-payload";
import { SendWarningsDialog } from "./SendWarningsDialog";
import { useComposeDraftAttachments } from "./useComposeDraftAttachments";
import { useComposeDraft } from "./useComposeDraft";
import { useComposeAttachments } from "./useComposeAttachments";
import { useComposeSend } from "./useComposeSend";
import type { ComposeAttachment } from "./compose-attachments";
import { ComposeAttachmentList } from "./ComposeAttachmentList";
import {
  ComposeHeaderFields,
  type ComposeHeaderFieldsHandle,
} from "./ComposeHeaderFields";
import { mergeAndDedupeRecipients } from "@/utils/email/reply-all";
import {
  type InstantIntroChange,
  type IntroRecipients,
  instantIntroHtml,
  planInstantIntro,
  reconcileInstantIntro,
  syncInstantIntroAfterEdit,
  undoInstantIntro,
} from "@/utils/instant-intro/instant-intro";
import { splitRecipientList } from "@/utils/email";
import { ComposeSignaturePicker } from "./ComposeSignaturePicker";
import { ShareAvailabilityPopover } from "./ShareAvailabilityPopover";
import { findSignatureId, getDraftSignatureHtml } from "./find-signature-id";
import {
  createInitialComposeContent,
  findSelectableSendAs,
  getSendAsSignatureHtml,
  withSentWithFooter,
} from "./initial-compose-content";
import {
  takeComposerRequest,
  useHasComposerRequest,
} from "./composer-requests";
import { WRITE_WITH_AI_ATTRIBUTE, WriteWithAiBox } from "./WriteWithAiBox";

export type ReplyingToEmail = {
  threadId?: string;
  headerMessageId?: string;
  messageId?: string;
  forwardedMessageId?: string;
  /**
   * The files that travel with a forward. They stay on the provider until the
   * send, so the composer shows them without ever holding their bytes.
   */
  /** An opened mailbox draft that already holds files. */
  draftHasAttachments?: boolean;
  forwardedAttachments?: Pick<
    EmailAttachmentMetadata,
    "id" | "filename" | "mimeType" | "size"
  >[];
  references?: string;
  subject: string;
  to: string;
  /**
   * Addresses to reply from, best first. The first that is one of the user's
   * send-as addresses is used, so mail sent to an alias is answered from it.
   */
  fromHint?: string;
  cc?: string;
  bcc?: string;
  draftHtml?: string;
  quotedContentHtml?: string;
  signatureHtml?: string;
  date?: string;
};

type ComposeEmailFormProps = {
  fromAccounts?: GetEmailAccountsResponse["emailAccounts"];
  /** One of `fromAccounts` to write from until the user picks a sender. */
  defaultFromAccountId?: string;
  /** Given the sender once the user picks one or starts writing. */
  onSenderFixed?: (emailAccountId: string) => void;
  layout?: "default" | "window";
  providerDraftMessageId?: string;
  draftKeyMessageId?: string;
  draftMode?: ReplyDraftMode;
  draftSessionId?: string;
  replyingToEmail?: ReplyingToEmail;
  refetch?: () => void;
  onSuccess?: (messageId: string, threadId: string) => void;
  onMarkDone?: () => void;
  /** Given the send's operation id just before it is queued to the outbox. */
  onSubmitting?: (operationId: string) => () => void;
  onClose?: (queuedOperationId?: string) => void;
  /** Given the account the restored message was written from. */
  onRestore?: (emailAccountId: string) => void;
  onDiscard?: (draftId?: string) => boolean | Promise<boolean>;
  /** `focus: false` keeps the popped-out window from taking the keyboard. */
  onPopOut?: (options?: ComposePopOutOptions) => void;
  /** A pop-out key asked for this composer: pops out once the editor is ready. */
  popOutRequestId?: number;
  /** Off for a window opened in the background, so focus stays where it went. */
  autoFocus?: boolean;
  /** Text to quote into the body; cleared through `onQuoteInserted`. */
  quote?: string;
  onQuoteInserted?: () => void;
};

export type ComposePopOutOptions = { focus?: boolean };

export type ComposeFormValues = Omit<
  SendEmailBody,
  "attachments" | "messageHtml"
>;

export function ComposeEmailForm(props: ComposeEmailFormProps) {
  useMailEngineDemand();
  return (
    <MailCoverageGate>
      <ComposeEmailFormWithEngine {...props} />
    </MailCoverageGate>
  );
}

function ComposeEmailFormWithEngine(props: ComposeEmailFormProps) {
  const { emailAccountId, provider, userEmail } = useAccount();
  // The default can arrive after the form opens, so it applies until the
  // user picks a sender or starts writing, which keeps what they wrote.
  const [fixedEmailAccountId, setFixedEmailAccountId] = useState<string>();
  const selectedEmailAccountId =
    fixedEmailAccountId ?? props.defaultFromAccountId ?? emailAccountId;
  const fixSender = (accountId: string) => {
    setFixedEmailAccountId(accountId);
    props.onSenderFixed?.(accountId);
  };
  const selectedAccountOverride =
    selectedEmailAccountId === emailAccountId
      ? undefined
      : selectedEmailAccountId;
  const {
    data: emailAccount,
    error,
    isLoading,
  } = useEmailAccountFull(selectedAccountOverride);
  const selectedFromAccount = props.fromAccounts?.find(
    (account) => account.id === selectedEmailAccountId,
  );
  const selectedAccountProvider =
    selectedFromAccount?.account.provider ?? provider;
  // The already-loaded account list knows the address, so compose still opens
  // when the lookup fails offline.
  const sendingAddress =
    emailAccount?.email ||
    selectedFromAccount?.email ||
    (selectedAccountOverride ? undefined : userEmail);
  // A failed lookup still lets the user compose, just without a signature.
  // Compose waits only while there is neither data nor an error: SWR keeps
  // isLoading set for a request started before the reload snapshot filled the
  // cache, and a reconnect refetch must not swap the open form to a spinner.
  // The form reads these only when it mounts, so after switching sender it
  // must wait for the new account's values rather than show the previous ones.
  const { data: composeSignature, error: signatureError } =
    useSWR<GetSignatureResponse>(
      getAccountScopedKey("/api/user/signature", selectedEmailAccountId),
      { keepPreviousData: false },
    );
  // A failed lookup sends from the default address, as before.
  const { data: sendAs, error: sendAsError } = useSWR<GetSendAsResponse>(
    getAccountScopedKey("/api/user/send-as", selectedEmailAccountId),
    { keepPreviousData: false },
  );

  const localDraftIdentity = props.draftSessionId
    ? {
        emailAccountId: selectedEmailAccountId,
        threadId: props.replyingToEmail?.threadId ?? props.draftSessionId,
        messageId: props.draftSessionId,
      }
    : undefined;

  const localDraft = useLocalReplyDraft(
    localDraftIdentity,
    !props.providerDraftMessageId &&
      props.draftKeyMessageId &&
      props.replyingToEmail?.threadId
      ? {
          emailAccountId: selectedEmailAccountId,
          threadId: props.replyingToEmail.threadId,
          messageId: props.draftKeyMessageId,
        }
      : undefined,
    props.draftMode,
  );
  const composeSessionKey = `${selectedEmailAccountId}:${props.replyingToEmail?.threadId ?? ""}:${props.draftSessionId ?? ""}`;
  const draftAttachments = useComposeDraftAttachments({
    emailAccountId: selectedEmailAccountId,
    sessionKey: composeSessionKey,
    storedDraft: localDraft.draft,
    loadMailboxDraft: Boolean(
      props.providerDraftMessageId &&
        props.replyingToEmail?.draftHasAttachments,
    ),
    providerDraftMessageId: props.providerDraftMessageId,
    enabled: !localDraft.isLoading,
  });
  return (
    <LoadingContent
      error={sendingAddress ? undefined : error}
      loading={
        (!sendingAddress && isLoading) ||
        localDraft.isLoading ||
        draftAttachments.isLoading ||
        (!composeSignature && !signatureError) ||
        (!sendAs && !sendAsError)
      }
    >
      {sendingAddress && (
        <ShortcutsProvider scopes={MAIL_SHORTCUT_SCOPES}>
          <ComposeEmailFormContent
            {...props}
            localDraftIdentity={localDraftIdentity}
            storedDraft={localDraft.draft}
            initialAttachments={draftAttachments.attachments}
            initialProviderDraftId={draftAttachments.draftId}
            initialDraftMissing={draftAttachments.draftMissing}
            draftLoadError={localDraft.error}
            accountProvider={selectedAccountProvider}
            accountSignatureHtml={composeSignature?.signatureHtml ?? ""}
            sendingAddress={sendingAddress}
            sendAsAddresses={sendAs?.addresses ?? []}
            instantIntroText={emailAccount?.instantIntroText}
            senderName={emailAccount?.name}
            sentWithFooterHtml={composeSignature?.footerHtml ?? ""}
            signatures={composeSignature?.signatures ?? []}
            key={composeSessionKey}
            onSelectEmailAccount={fixSender}
            onWrite={() => {
              if (!fixedEmailAccountId) fixSender(selectedEmailAccountId);
            }}
            selectedEmailAccountId={selectedEmailAccountId}
          />
        </ShortcutsProvider>
      )}
    </LoadingContent>
  );
}

function ComposeEmailFormContent({
  layout = "default",
  draftKeyMessageId,
  providerDraftMessageId,
  draftMode,
  storedDraft,
  draftLoadError,
  replyingToEmail,
  fromAccounts,
  accountProvider,
  accountSignatureHtml,
  sendingAddress,
  sendAsAddresses,
  instantIntroText,
  senderName,
  sentWithFooterHtml,
  signatures,
  selectedEmailAccountId,
  onSelectEmailAccount,
  onWrite,
  refetch,
  onSuccess,
  onMarkDone,
  onSubmitting,
  onClose,
  onRestore,
  onDiscard,
  onPopOut,
  popOutRequestId,
  autoFocus = true,
  quote,
  onQuoteInserted,
  localDraftIdentity,
  initialAttachments,
  initialProviderDraftId,
  initialDraftMissing,
}: ComposeEmailFormProps & {
  localDraftIdentity?: ReplyDraftIdentity;
  storedDraft?: StoredReplyDraft;
  initialAttachments: ComposeAttachment[];
  initialProviderDraftId?: string;
  initialDraftMissing: boolean;
  draftLoadError?: Error;
  accountProvider: string;
  accountSignatureHtml: string;
  sendingAddress: string;
  sendAsAddresses: SendAsAddress[];
  /** The account's Instant Intro line; empty uses the default. */
  instantIntroText?: string | null;
  /** The sending account's name, for the {my_first_name} snippet variable. */
  senderName?: string | null;
  sentWithFooterHtml: string;
  signatures: GetSignatureResponse["signatures"];
  selectedEmailAccountId: string;
  onSelectEmailAccount: (emailAccountId: string) => void;
  onWrite: () => void;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const isComposeWindow = layout === "window";
  const isInlineReply = Boolean(draftKeyMessageId && replyingToEmail?.threadId);
  const canScheduleDelivery = isInlineReply || isComposeWindow;
  const initialSendAs = findSelectableSendAs(
    replyingToEmail?.fromHint,
    sendAsAddresses,
  );
  const initialFrom = initialSendAs && formatSendAsAddress(initialSendAs);
  const client = useOptionalMailClient() ?? getActiveMailClient();
  const [sendAt, setSendAt] = useState(storedDraft?.content?.sendAt ?? "");
  const [remindAt, setRemindAt] = useState(
    storedDraft?.content?.remindAt ?? "",
  );
  // Send later's "Cancel if they reply first" watches a conversation, so a
  // new email has nothing to watch.
  const canCancelOnReply = Boolean(replyingToEmail?.threadId);
  const [cancelOnReply, setCancelOnReply] = useState(
    Boolean(storedDraft?.content?.cancelOnReply),
  );
  const [submissionError, setSubmissionError] = useState(() => {
    const times = parseDeliveryTimes(sendAt, remindAt);
    return times.valid ? "" : i18n._(times.error);
  });
  const editorInitialized = useRef(false);
  const [editorReady, setEditorReady] = useState(false);
  const [shareAvailabilityOpen, setShareAvailabilityOpen] = useState(false);

  const [initialComposer] = useState(() =>
    createInitialComposeContent({
      storedDraft,
      initialAttachments,
      replyingToEmail,
      initialSendAs,
      sendAsAddresses,
      accountSignatureHtml,
      sentWithFooterHtml,
    }),
  );
  const { draft: initialDraft, preservedBlocks } = initialComposer;
  const [signatureId, setSignatureId] = useState(() =>
    findSignatureId(signatures, getDraftSignatureHtml(initialDraft)),
  );
  const pendingRecipientsRef = useRef<Record<ComposeRecipientField, string>>({
    to: "",
    cc: "",
    bcc: "",
  });
  // Forwards start without a recipient, so focus To. Replies already have one.
  const startsAtRecipients = draftMode === "forward" || !replyingToEmail;
  const focusRecipientField = autoFocus && startsAtRecipients;
  const isMountedRef = useRef(true);
  const editorRef = useRef<EmailEditorHandle>(null);
  const headerFieldsRef = useRef<ComposeHeaderFieldsHandle>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const inlineImageInputRef = useRef<HTMLInputElement>(null);
  const sendAndMarkDoneButtonRef = useRef<HTMLButtonElement>(null);
  const deliveryOptionsRef = useRef<DeliveryOptionsHandle>(null);
  const shortcutOwnerId = useId();
  const {
    register,
    getValues,
    handleSubmit,
    formState: { errors, isSubmitting },
    watch,
    setValue,
  } = useForm<ComposeFormValues>({
    defaultValues: storedDraft?.content?.values
      ? {
          // Drafts saved before send-as support carry no sender; leaving it
          // unset would show the default while the mailbox draft keeps its own.
          ...storedDraft.content.values,
          from: storedDraft.content.values.from ?? initialFrom,
        }
      : {
          replyToEmail: getReplyToEmailPayload(replyingToEmail),
          subject: replyingToEmail?.subject,
          from: initialFrom,
          to: replyingToEmail?.to,
          cc: replyingToEmail?.cc,
          bcc: replyingToEmail?.bcc,
        },
  });
  // Set once the attachment and draft hooks below exist; snippets call them
  // only after the user picks one.
  const snippetAttachFilesRef = useRef<(files: File[]) => Promise<void>>(
    async () => {},
  );
  const captureDraftRef = useRef<() => void>(() => {});
  const applySnippetDefaults = (defaults: SnippetDraftDefaults) => {
    for (const field of ["to", "cc", "bcc"] as const) {
      const added = defaults[field]?.trim();
      if (!added) continue;
      setValue(
        field,
        mergeAndDedupeRecipients(
          splitRecipientList(getValues(field) ?? ""),
          added,
        ).join(","),
      );
    }
    // Inline replies keep the thread's subject.
    if (defaults.subject && !isInlineReply && !getValues("subject")?.trim())
      setValue("subject", defaults.subject);
    captureDraftRef.current();
  };

  useReplyRecipientDefaults({
    to: replyingToEmail?.to,
    cc: replyingToEmail?.cc,
    getValues,
    setValue,
  });
  const {
    onSlashKeyDown,
    onSlashTrigger,
    openPicker: openSnippetPicker,
    pendingFileLoadsRef: pendingSnippetFileLoadsRef,
    toolbar: snippetToolbar,
  } = useComposeSnippets({
    editorRef,
    to: watch("to"),
    senderName,
    onApplyDefaults: applySnippetDefaults,
    onAttachFiles: (files) => snippetAttachFilesRef.current(files),
  });

  const draft = useComposeDraft({
    emailAccountId: selectedEmailAccountId,
    accountProvider,
    client,
    storedDraft,
    draftLoadError,
    localDraftIdentity,
    providerDraftMessageId,
    initialProviderDraftId,
    initialDraftMissing,
    draftMode,
    initialComposer,
    editorRef,
    getValues,
    watch,
    pendingRecipientsRef,
    sendAt,
    remindAt,
    cancelOnReply,
  });
  const {
    attachments,
    captureDraft,
    flushDraft,
    draftSaveError,
    providerAutosaveError,
    discard,
    isDiscarding,
  } = draft;
  const {
    forwardedAttachments,
    addFiles,
    removeAttachment,
    removeUnusedInlineAttachments,
    handleFileInput,
  } = useComposeAttachments({
    draft,
    emailAccountId: selectedEmailAccountId,
    editorRef,
    isSubmitting,
    replyingToEmail,
  });
  snippetAttachFilesRef.current = async (files) => {
    await addFiles(files, "attachment").catch(() =>
      toastError({
        description: t`The snippet's files could not be attached.`,
      }),
    );
  };
  captureDraftRef.current = () => captureDraft();

  // Instant Intro: what Cmd+Shift+I changed, so Cmd+Z in the message, or Z
  // from its toast, can put the recipients back along with the thank-you line.
  const instantIntroRef = useRef<InstantIntroChange | null>(null);
  const instantIntroToastRef = useRef<string | number | null>(null);
  const currentRecipients = (): IntroRecipients => ({
    to: getValues("to") ?? "",
    cc: getValues("cc") ?? "",
    bcc: getValues("bcc") ?? "",
  });
  const setRecipients = (recipients: IntroRecipients) => {
    headerFieldsRef.current?.clearPendingRecipients();
    setValue("to", recipients.to);
    setValue("cc", recipients.cc);
    setValue("bcc", recipients.bcc);
  };
  const handleEditorHistoryChange = () => {
    const intro = instantIntroRef.current;
    const editor = editorRef.current;
    if (!intro || !editor) return;
    const { change, recipients } = reconcileInstantIntro(intro, {
      html: editor.getLeadingHtml(),
      current: currentRecipients(),
    });
    instantIntroRef.current = change;
    if (recipients) setRecipients(recipients);
    if (change.applied !== intro.applied) captureDraft();
  };
  // Typing, not undo: a thank-you line deleted or reworded by hand stops
  // counting, so undoing some later edit leaves the recipients alone.
  const syncInstantIntro = () => {
    const intro = instantIntroRef.current;
    const editor = editorRef.current;
    if (!intro || !editor || editor.isChangingHistory()) return;
    instantIntroRef.current = syncInstantIntroAfterEdit(
      intro,
      editor.getLeadingHtml(),
    );
  };
  const undoInstantIntroFromToast = (applied: InstantIntroChange) => {
    const intro = instantIntroRef.current;
    // A later Cmd+Shift+I or an undo in the message already replaced it.
    if (!isMountedRef.current || !intro || intro.before !== applied.before)
      return;
    const result = undoInstantIntro(intro, currentRecipients());
    if (!result) return;
    editorRef.current?.removeLeadingLine(intro.line);
    instantIntroRef.current = result.change;
    if (result.recipients) setRecipients(result.recipients);
    captureDraft();
  };

  const handleEditorStateChange = (state: EmailEditorState) => {
    removeUnusedInlineAttachments(state.inlineContentIds);
    if (!editorInitialized.current) {
      queueMicrotask(() => {
        editorInitialized.current = true;
        setEditorReady(true);
      });
      return;
    }
    syncInstantIntro();
    captureDraft();
  };

  // Inserted once the editor is live so the quote is captured into the draft.
  useEffect(() => {
    if (!quote || !editorReady) return;
    if (editorRef.current?.insertQuote(quote)) onQuoteInserted?.();
  }, [quote, editorReady, onQuoteInserted]);

  // Write with AI (⌘J). The selection is kept now: the box takes the focus.
  const [writeWithAi, setWriteWithAi] = useState<{
    selection: EmailEditorSelection | null;
  } | null>(null);
  const toggleWriteWithAi = useCallback(() => {
    setWriteWithAi((open) =>
      open
        ? null
        : { selection: editorRef.current?.captureSelection() ?? null },
    );
  }, []);
  // A reply's thread gives the AI its context, unless the reply is now sent
  // from another account that cannot read that thread.
  const replyThreadId = replyingToEmail?.threadId;
  const writeWithAiThreadId =
    selectedEmailAccountId === emailAccountId ? replyThreadId : undefined;

  // An Instant Reply suggestion or ⌘J on the conversation, asked for before
  // this reply opened (or while it was open).
  const hasComposerRequest = useHasComposerRequest(
    replyingToEmail ? replyThreadId : undefined,
  );
  useEffect(() => {
    if (!hasComposerRequest || !editorReady || !replyThreadId) return;
    const request = takeComposerRequest(replyThreadId);
    if (!request) return;
    if (request.text) editorRef.current?.insertText(request.text);
    if (request.writeWithAi)
      setWriteWithAi({
        selection: editorRef.current?.captureSelection() ?? null,
      });
    else editorRef.current?.focus();
  }, [hasComposerRequest, editorReady, replyThreadId]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      // Z must not reach back into a composer that is gone.
      if (instantIntroToastRef.current !== null)
        toast.dismiss(instantIntroToastRef.current);
    };
  }, []);

  const { onSubmit, sendWarnings, dismissSendWarnings, sendDespiteWarnings } =
    useComposeSend({
      draft,
      initialComposer,
      emailAccountId: selectedEmailAccountId,
      client,
      editorRef,
      formRef,
      sendAndMarkDoneButtonRef,
      pendingRecipientsRef,
      forwardedAttachmentCount: forwardedAttachments.length,
      sendAt,
      remindAt,
      cancelOnReply: canCancelOnReply && cancelOnReply,
      setSubmissionError,
      isInlineReply,
      canScheduleDelivery,
      replyingToEmail,
      draftKeyMessageId,
      providerDraftMessageId,
      localDraftIdentity,
      refetch,
      onSuccess,
      onMarkDone,
      onSubmitting,
      onClose,
      onRestore,
      pendingFileLoadsRef: pendingSnippetFileLoadsRef,
    });

  const updatePendingRecipient = useCallback(
    (field: ComposeRecipientField, query: string) => {
      pendingRecipientsRef.current[field] = query;
      queueMicrotask(() => {
        if (isMountedRef.current) captureDraft();
      });
    },
    [captureDraft],
  );

  const selectedSendAs = findSelectableSendAs(watch("from"), sendAsAddresses);
  // Gmail swaps in each address's own signature, keeping what was written.
  const changeSendAs = (email: string) => {
    const address = sendAsAddresses.find((item) => item.email === email);
    if (!address) return;
    const previousSignature = getSendAsSignatureHtml(
      selectedSendAs,
      sendAsAddresses,
      accountSignatureHtml,
    );
    const nextSignature = getSendAsSignatureHtml(
      address,
      sendAsAddresses,
      accountSignatureHtml,
    );
    setValue("from", formatSendAsAddress(address));
    if (nextSignature !== previousSignature) {
      editorRef.current?.replaceSignature(
        withSentWithFooter(nextSignature, sentWithFooterHtml),
      );
      setSignatureId(findSignatureId(signatures, nextSignature));
    }
  };
  const handleSendAtChange = (value: string) => {
    const nextRemindAt = getReminderAfterSendTimeChange(value, remindAt);
    setSubmissionError("");
    setSendAt(value);
    setRemindAt(nextRemindAt);
    captureDraft({ sendAt: value, remindAt: nextRemindAt });
  };
  const handleRemindAtChange = (value: string) => {
    setSubmissionError("");
    setRemindAt(value);
    captureDraft({ remindAt: value });
  };
  const handleCancelOnReplyChange = (value: boolean) => {
    setCancelOnReply(value);
    captureDraft({ cancelOnReply: value });
  };
  const handleDiscard = useCallback(async () => {
    if (!onDiscard || isSubmitting) return;
    await discard(onDiscard);
  }, [discard, isSubmitting, onDiscard]);

  // The popped-out composer reopens from the local draft, so keep writing
  // here if the latest edits could not be saved.
  const handlePopOut = async () => {
    if (!onPopOut || isSubmitting) return;
    if (await flushDraft()) onPopOut();
  };
  usePopOutOnRequest({
    requestId: popOutRequestId,
    ready: editorReady,
    popOut: onPopOut ? handlePopOut : undefined,
  });
  // Superhuman's Cmd+/: an inline draft goes to its own window first, so it
  // stays open while the search runs.
  const handlePopOutAndSearch = () =>
    popOutDraftAndSearch({ isSubmitting, flushDraft, onPopOut });
  const popOutButton = onPopOut && (
    <Tooltip shortcuts={["popOutDraft"]}>
      <Button
        aria-label={t`Pop out draft`}
        className="ml-auto size-7 shrink-0 hover:bg-transparent"
        disabled={isSubmitting}
        onClick={handlePopOut}
        size="icon"
        type="button"
        variant="ghostMuted"
      >
        <PictureInPicture2Icon className="size-4" />
      </Button>
    </Tooltip>
  );

  // A press in another draft is declined, not swallowed, so that draft's
  // own hook (or the mail screen's) still gets it.
  const forThisForm =
    (handler: () => void): ShortcutHandler =>
    (event) => {
      if (!isShortcutForForm(event, formRef.current, shortcutOwnerId))
        return SHORTCUT_DECLINED;
      handler();
    };
  // ⌘↵ in the Write with AI box writes rather than sending.
  const outsideWriteWithAi =
    (handler: () => void): ShortcutHandler =>
    (event) => {
      if (
        event?.target instanceof Element &&
        event.target.closest(`[${WRITE_WITH_AI_ATTRIBUTE}]`)
      )
        return;
      return forThisForm(handler)(event);
    };
  useShortcuts({
    send: outsideWriteWithAi(() => {
      if (!isSubmitting) formRef.current?.requestSubmit();
    }),
    sendAndMarkDone: onMarkDone
      ? outsideWriteWithAi(() => {
          const submitter = sendAndMarkDoneButtonRef.current;
          if (submitter && !isSubmitting)
            formRef.current?.requestSubmit(submitter);
        })
      : undefined,
    sendLater:
      canScheduleDelivery && !isSubmitting
        ? forThisForm(() => deliveryOptionsRef.current?.open("sendLater"))
        : undefined,
    remindMe:
      canScheduleDelivery && !isSubmitting
        ? forThisForm(() => deliveryOptionsRef.current?.open("remindMe"))
        : undefined,
    attachFiles: forThisForm(() => {
      if (!isSubmitting) attachmentInputRef.current?.click();
    }),
    focusTo: forThisForm(() => headerFieldsRef.current?.focus("to")),
    focusCc: forThisForm(() => headerFieldsRef.current?.focus("cc")),
    focusBcc: forThisForm(() => headerFieldsRef.current?.focus("bcc")),
    focusFrom: forThisForm(() => headerFieldsRef.current?.focus("from")),
    focusSubject: isInlineReply
      ? undefined
      : forThisForm(() => headerFieldsRef.current?.focus("subject")),
    focusBody: forThisForm(() => editorRef.current?.focus()),
    // Instant Intro: the introducer leaves for Bcc, the people introduced
    // move up to To, and a thank-you line goes above the message.
    moveToBcc: forThisForm(() => {
      // Moving would clear text still being typed; if any of it is not an
      // address yet, nothing moves, so none of it is lost.
      const unfinishedField = findUnfinishedRecipientField(
        pendingRecipientsRef.current,
      );
      if (unfinishedField) {
        toastError({
          description: t`Finish or remove the address you're typing first.`,
        });
        headerFieldsRef.current?.focus(unfinishedField);
        return;
      }
      // Text still being typed counts as a recipient, as it does on send.
      const recipients = resolveComposeRecipientFields({
        selectedRecipients: {
          to: watch("to"),
          cc: watch("cc"),
          bcc: watch("bcc"),
        },
        pendingRecipients: pendingRecipientsRef.current,
      });
      const change = planInstantIntro(
        {
          to: recipients.to,
          cc: recipients.cc ?? "",
          bcc: recipients.bcc ?? "",
        },
        instantIntroText,
      );
      if (!change) return;
      setRecipients(change.after);
      const inserted = Boolean(
        change.line &&
          editorRef.current?.prependHtml(instantIntroHtml(change.line)),
      );
      instantIntroRef.current = inserted ? change : null;
      captureDraft();
      if (inserted)
        instantIntroToastRef.current = toastUndo({
          message: t`Instant Intro: moved to Bcc`,
          shortcut: getShortcutHint("undo"),
          onUndo: () => undoInstantIntroFromToast(change),
        });
      // The reply goes on below the thank-you line.
      if (!inserted) headerFieldsRef.current?.focus("to");
    }),
    insertSnippet: forThisForm(openSnippetPicker),
    shareAvailability: forThisForm(() => {
      if (!isSubmitting) setShareAvailabilityOpen((open) => !open);
    }),
    writeWithAi: isSubmitting ? undefined : forThisForm(toggleWriteWithAi),
    popOutDraft: onPopOut ? forThisForm(handlePopOut) : undefined,
    popOutDraftAndSearch: forThisForm(handlePopOutAndSearch),
    discardDraft: onDiscard ? forThisForm(handleDiscard) : undefined,
  });

  return (
    <form
      data-compose-form=""
      data-inline-reply={isInlineReply || undefined}
      data-shortcut-zone="compose"
      ref={formRef}
      style={
        isInlineReply && !isComposeWindow
          ? ({
              "--email-editor-content-min-height": "56px",
              "--email-editor-content-padding": "0.25rem 0",
            } as CSSProperties)
          : undefined
      }
      onInput={onWrite}
      onSubmit={handleSubmit(onSubmit)}
      className={cn(
        isComposeWindow
          ? "flex h-full min-h-0 flex-col overflow-hidden [&_[data-email-editor-root]]:min-h-0 [&_[data-email-editor-root]]:flex-1"
          : "space-y-2",
        isInlineReply &&
          "[&_[data-email-editor-root]]:text-neutral-900 dark:[&_[data-email-editor-root]]:text-neutral-100",
        isInlineReply &&
          !isComposeWindow &&
          "space-y-2 border-t border-border pt-4",
      )}
    >
      <ComposeHeaderFields
        isComposeWindow={isComposeWindow}
        isInlineReply={isInlineReply}
        replyingToEmail={replyingToEmail}
        fromAccounts={fromAccounts}
        accountProvider={accountProvider}
        selectedEmailAccountId={selectedEmailAccountId}
        onSelectEmailAccount={onSelectEmailAccount}
        sendingAddress={sendingAddress}
        sendAsAddresses={sendAsAddresses}
        selectedSendAs={selectedSendAs}
        sendAsDisabled={!editorReady}
        onChangeSendAs={changeSendAs}
        recipients={{ to: watch("to"), cc: watch("cc"), bcc: watch("bcc") }}
        onRecipientsChange={(field, recipients) => setValue(field, recipients)}
        pendingRecipientsRef={pendingRecipientsRef}
        onPendingRecipientChange={updatePendingRecipient}
        focusRecipientField={focusRecipientField}
        // Inline replies hide the subject, so a required one would block send
        // with no visible error when the thread or draft has none.
        subjectRegisterProps={register("subject", { required: !isInlineReply })}
        subjectError={errors.subject}
        popOutButton={popOutButton}
        handleRef={headerFieldsRef}
      />

      {writeWithAi && (
        <div className={cn(isComposeWindow && "shrink-0 px-4 pt-2")}>
          <WriteWithAiBox
            editorRef={editorRef}
            emailAccountId={selectedEmailAccountId}
            threadId={writeWithAiThreadId}
            selection={writeWithAi.selection}
            onClose={() => setWriteWithAi(null)}
          />
        </div>
      )}

      <EmailEditor
        placeholder={isInlineReply ? "" : t`Write a message…`}
        appearance={isComposeWindow || isInlineReply ? "seamless" : "contained"}
        autofocus={autoFocus && !startsAtRecipients}
        onHistoryChange={handleEditorHistoryChange}
        onSlashKeyDown={onSlashKeyDown}
        onSlashTrigger={onSlashTrigger}
        ref={editorRef}
        initialHtml={initialDraft.editableHtml}
        mode={initialDraft.mode}
        onStateChange={handleEditorStateChange}
        onImageFiles={(files) => {
          addFiles(files, "inline").catch(() =>
            toastError({ description: t`The image could not be read.` }),
          );
        }}
        preservedBlocks={preservedBlocks}
        resolveRemoteImages={resolveRemoteImages}
      />

      <SendWarningsDialog
        warnings={sendWarnings}
        onDismiss={dismissSendWarnings}
        onSendAnyway={sendDespiteWarnings}
      />
      {submissionError && (
        <p
          role="alert"
          className={cn(
            "text-destructive text-sm",
            isComposeWindow && "shrink-0 px-4",
          )}
        >
          {submissionError}
        </p>
      )}
      <ComposeAttachmentList
        attachments={attachments}
        forwardedAttachments={forwardedAttachments}
        isComposeWindow={isComposeWindow}
        onRemove={removeAttachment}
      />

      <div
        className={cn(
          "flex flex-wrap items-center justify-between gap-2",
          isComposeWindow && "shrink-0 px-4 py-2",
        )}
      >
        <div className="flex flex-wrap items-center gap-1">
          <Tooltip
            shortcuts={onMarkDone ? ["send", "sendAndMarkDone"] : ["send"]}
            showShortcutLabels={!!onMarkDone}
          >
            <Button disabled={isSubmitting} type="submit" variant="gradient">
              {isSubmitting && <ButtonLoader />}
              <Trans>Send</Trans>
            </Button>
          </Tooltip>
          <button
            aria-hidden
            hidden
            ref={sendAndMarkDoneButtonRef}
            tabIndex={-1}
            type="submit"
          />
          {canScheduleDelivery && (
            <DeliveryOptions
              ref={deliveryOptionsRef}
              sendAt={sendAt}
              remindAt={remindAt}
              disabled={isSubmitting}
              onSendAtChange={handleSendAtChange}
              onRemindAtChange={handleRemindAtChange}
              shortcutOwnerId={shortcutOwnerId}
              emailAccountId={selectedEmailAccountId}
              recipients={[watch("to"), watch("cc"), watch("bcc")].filter(
                (value): value is string => Boolean(value?.trim()),
              )}
              canCancelOnReply={canCancelOnReply}
              cancelOnReply={cancelOnReply}
              onCancelOnReplyChange={handleCancelOnReplyChange}
            />
          )}
        </div>

        <div className="flex items-center gap-0.5 text-muted-foreground">
          {snippetToolbar}
          <ShareAvailabilityPopover
            disabled={isSubmitting || !editorReady}
            editorRef={editorRef}
            emailAccountId={selectedEmailAccountId}
            onOpenChange={setShareAvailabilityOpen}
            open={shareAvailabilityOpen}
            shortcutOwnerId={shortcutOwnerId}
          />
          <Tooltip shortcuts={["writeWithAi"]}>
            <Button
              aria-label={t`Write with AI`}
              aria-pressed={Boolean(writeWithAi)}
              className="hover:bg-transparent"
              disabled={isSubmitting || !editorReady}
              onClick={toggleWriteWithAi}
              size="icon"
              type="button"
              variant="ghostMuted"
            >
              <SparklesIcon className="size-4" />
            </Button>
          </Tooltip>
          <ComposeSignaturePicker
            signatures={signatures}
            selectedId={signatureId}
            disabled={isSubmitting || !editorReady}
            onSelect={(signature) => {
              if (
                editorRef.current?.replaceSignature(
                  withSentWithFooter(
                    signature.signatureHtml,
                    sentWithFooterHtml,
                  ),
                )
              )
                setSignatureId(signature.id);
            }}
          />
          <VoiceInput
            onInsert={(text) => {
              editorRef.current?.insertText(
                text.endsWith(" ") ? text : `${text} `,
              );
            }}
            onSend={(text) => {
              editorRef.current?.insertText(
                text.endsWith(" ") ? text : `${text} `,
              );
            }}
          />
          <input
            className="hidden"
            data-testid="compose-attachments-input"
            multiple
            onChange={handleFileInput("attachment")}
            ref={attachmentInputRef}
            type="file"
          />
          <Tooltip shortcuts={["attachFiles"]}>
            <Button
              aria-label={t`Attach files`}
              className="hover:bg-transparent"
              disabled={isSubmitting}
              onClick={() => attachmentInputRef.current?.click()}
              size="icon"
              type="button"
              variant="ghostMuted"
            >
              <PaperclipIcon className="size-4" />
            </Button>
          </Tooltip>
          <input
            accept={EMAIL_INLINE_IMAGE_MIME_TYPES.join(",")}
            className="hidden"
            data-testid="compose-inline-image-input"
            multiple
            onChange={handleFileInput("inline")}
            ref={inlineImageInputRef}
            type="file"
          />
          <Button
            aria-label={t`Insert inline images`}
            className="hover:bg-transparent"
            disabled={isSubmitting}
            onClick={() => inlineImageInputRef.current?.click()}
            size="icon"
            type="button"
            variant="ghostMuted"
          >
            <ImageIcon className="size-4" />
          </Button>
          {onDiscard && (
            <Tooltip shortcuts={["discardDraft"]}>
              <Button
                aria-label={t`Discard draft`}
                className="hover:bg-transparent"
                disabled={isSubmitting || isDiscarding}
                onClick={handleDiscard}
                size="icon"
                type="button"
                variant="ghostMuted"
              >
                <TrashIcon className="size-4" />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>
      {providerAutosaveError && (
        <p role="alert" className="text-xs text-destructive">
          {providerAutosaveError}
        </p>
      )}
      {localDraftIdentity && draftSaveError && (
        <p role="alert" className="text-xs text-destructive">
          {draftSaveError}
        </p>
      )}
    </form>
  );
}

function isShortcutForForm(
  event: KeyboardEvent | undefined,
  form: HTMLFormElement | null,
  shortcutOwnerId: string,
) {
  if (!(event?.target instanceof Node)) return false;
  if (form?.contains(event.target)) return true;
  if (!(event.target instanceof Element)) return false;

  return (
    event.target
      .closest("[data-compose-shortcut-owner]")
      ?.getAttribute("data-compose-shortcut-owner") === shortcutOwnerId
  );
}

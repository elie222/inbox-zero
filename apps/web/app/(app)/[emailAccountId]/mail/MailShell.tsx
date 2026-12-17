"use client";

import type { ListThread } from "./types";

import { MailPanelErrorBoundary } from "@/app/(app)/[emailAccountId]/mail/MailPanelErrorBoundary";
import { isThreadStarred } from "@/app/(app)/[emailAccountId]/mail/star-state";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { emailMessageContextSchema } from "@/utils/ai/assistant/chat-context-validation";
import { latestShownMessage } from "@/app/(app)/[emailAccountId]/mail/latest-shown-message";
import { useHiddenDraftMessageIds } from "@/hooks/useHiddenDraftMessageIds";
import { useChatActions } from "@/providers/ChatProvider";
import { buildChatMailView } from "@/app/(app)/[emailAccountId]/mail/chat-mail-view";
import type { MailScreenAction } from "@/utils/ai/assistant/mail-screen-action";
import { parseAsString, useQueryState, useQueryStates } from "nuqs";
import { Trans, useLingui } from "@lingui/react/macro";
import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useRouter } from "next/navigation";
import { ChevronLeftIcon } from "lucide-react";
import { toast } from "sonner";
import { ListToolbar } from "@/app/(app)/[emailAccountId]/mail/ListToolbar";
import { getMailSearchFolders } from "@/app/(app)/[emailAccountId]/mail/outlook-folder-list";
import {
  getMailCategories,
  getMailNavPath,
  MAIL_REMINDERS_TYPE,
  MAIL_SCHEDULED_TYPE,
  MAILBOX_ITEMS,
} from "@/app/(app)/[emailAccountId]/mail/MailSidebar";
import { dispatchReaderCommand } from "@/components/email-list/reader-commands";
import { useComposeModal } from "@/providers/ComposeModalProvider";
import { MailShellSidebar } from "@/app/(app)/[emailAccountId]/mail/MailShellSidebar";
import { MailAccountTabs } from "@/app/(app)/[emailAccountId]/mail/MailAccountTabs";
import { MailSplitTabs } from "@/app/(app)/[emailAccountId]/mail/MailSplitTabs";
import { SelectAllCheckbox } from "@/app/(app)/[emailAccountId]/mail/SelectAllCheckbox";
import { MailListPanel } from "@/app/(app)/[emailAccountId]/mail/MailListPanel";
import { MailReaderPane } from "@/app/(app)/[emailAccountId]/mail/MailReaderPane";
import { MailPreviewOverlay } from "@/app/(app)/[emailAccountId]/mail/MailPreviewOverlay";
import { ScheduledEmailList } from "@/app/(app)/[emailAccountId]/mail/ScheduledEmailList";
import { RemindersList } from "@/app/(app)/[emailAccountId]/mail/RemindersList";
import {
  type PendingComposeRequest,
  resolvePendingComposeRequest,
} from "@/app/(app)/[emailAccountId]/mail/pending-compose-request";
import type { MailboxItem } from "@/app/(app)/[emailAccountId]/mail/MailboxItemContextMenu";
import { ListSenderCommands } from "@/app/(app)/[emailAccountId]/mail/ListSenderCommands";
import { extractEmailAddress, isSameEmailAddress } from "@/utils/email";
import { LabelPickerDialog } from "@/app/(app)/[emailAccountId]/mail/LabelPickerDialog";
import { SplitPickerDialog } from "@/app/(app)/[emailAccountId]/mail/SplitPickerDialog";
import {
  canAddSendersToSplit,
  type SenderThread,
} from "@/utils/split-inbox/split-senders";
import { InboxZeroCelebration } from "@/app/(app)/[emailAccountId]/mail/InboxZeroCelebration";
import { ThreadList } from "@/app/(app)/[emailAccountId]/mail/ThreadList";
import { useStableCallback } from "@/app/(app)/[emailAccountId]/mail/use-stable-callback";
import { useTranslateThread } from "@/app/(app)/[emailAccountId]/mail/use-thread-translation";
import { GmailLabel } from "@/utils/gmail/label";
import { Tooltip } from "@/components/Tooltip";
import {
  flattenOutlookFolders,
  type OutlookFolder,
} from "@/utils/outlook/folders";
import {
  didUserMoveOnDuringAction,
  getComposeTargetMessageId,
  getActiveThreadIndex,
  getSearchFocus,
  getNextThreadAfterRemoval,
  getPreviousThreadAfterRemoval,
  getRemovedOpenThreadKey,
  resolveThreadActionTargets,
  shouldMoveToPreviousAfterRemoval,
} from "@/app/(app)/[emailAccountId]/mail/thread-list-behavior";
import {
  getListThreadKey,
  getListThreadSelection,
  getThreadSelectionKey,
  type MailLayoutMode,
  type ThreadSelection,
} from "@/app/(app)/[emailAccountId]/mail/types";
import type { ThreadMessage } from "@/components/email-list/types";
import { useMailThreads } from "@/app/(app)/[emailAccountId]/mail/use-mail-threads";
import { useCombinedMailThreads } from "@/app/(app)/[emailAccountId]/mail/use-combined-mail-threads";
import {
  type ThreadActionTarget,
  useThreadActions,
} from "@/app/(app)/[emailAccountId]/mail/use-thread-actions";
import { useOptimisticArchive } from "@/app/(app)/[emailAccountId]/mail/use-optimistic-archive";
import { useOptionalMailClient } from "@inboxzero/mail-react/MailEngineProvider";
import { MailProductFrame } from "@inboxzero/mail-ui/MailProductFrame";
import { MailEngineConnectionBanner } from "@/utils/mail-engine/MailEngineConnectionBanner";
import { useThreadSelection } from "@/app/(app)/[emailAccountId]/mail/use-thread-selection";
import {
  bundleInboxThreads,
  isBundleEligibleSplit,
} from "@/app/(app)/[emailAccountId]/mail/inbox-bundles";
import { isOtpThread } from "@/app/(app)/[emailAccountId]/mail/otp-code";
import {
  copySelectedThreadText,
  findSelectAllReader,
  selectThreadText,
} from "@/app/(app)/[emailAccountId]/mail/thread-select-all";
import { useWarmNeighbourThreads } from "@/app/(app)/[emailAccountId]/mail/use-warm-neighbour-threads";
import { useMailPerformanceTelemetry } from "@/app/(app)/[emailAccountId]/mail/use-mail-performance-telemetry";
import {
  isThreadArchived,
  isThreadUnread,
} from "@/app/(app)/[emailAccountId]/mail/read-state";
import {
  MailLayout,
  MailSetupState,
  MailSplitFilterKind,
} from "@/generated/prisma/enums";
import { MailSetupPanel } from "@/app/(app)/[emailAccountId]/mail/MailSetupPanel";
import { isDefaultAllMailSplit } from "@/utils/split-inbox/initial-splits";
import { useSidebar } from "@/components/ui/sidebar";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { mailPreviewAtom, mailScreenMountedAtom } from "@/store/mail-preview";
import {
  commandPaletteOpenAtom,
  commandPalettePageAtom,
  mailCommandContextAtom,
  senderCommandContextAtom,
  shortcutsDialogOpenAtom,
} from "@/store/command-palette";
import {
  EmailAccountScopeProvider,
  useAccount,
} from "@/providers/EmailAccountProvider";
import {
  isGoogleProvider,
  isMicrosoftProvider,
} from "@/utils/email/provider-types";
import { getOpenInMailboxLabel } from "@/utils/url";
import { useEmailLabels } from "@/providers/EmailLabelsProvider";
import { toastError, toastSuccess, undoLatestToast } from "@/components/Toast";
import { useDisplayedEmail } from "@/hooks/useDisplayedEmail";
import { useLabels } from "@/hooks/useLabels";
import { useFolders } from "@/hooks/useFolders";
import { useMailSettings } from "@/hooks/useMailSettings";
import { useAccounts } from "@/hooks/useAccounts";
import { useThread } from "@/hooks/useThread";
import { cn } from "@/utils";
import { useShortcuts } from "@/lib/shortcuts/useShortcuts";
import type { ShortcutHandlers } from "@/lib/shortcuts/registry";
import { updateMailPreferencesAction } from "@/utils/actions/mail-split";
import type { UpdateMailPreferencesBody } from "@/utils/actions/mail-split.validation";
import { submitConversationChange } from "@/utils/mail-engine/submit-conversations";
import { admissionRejectionCopy } from "@/utils/mail-engine/admission-notice";
import {
  getPortableLabelSplits,
  type MailSplit,
  OTHER_SPLIT_ID,
  splitToThreadsQuery,
  mailTypeToThreadsQuery,
  threadListQueryRequiresInbox,
} from "@/utils/split-inbox/split-query";
import { getActionErrorMessage } from "@/utils/error";
import { prefixPath } from "@/utils/path";
import {
  getMailAccountUrl,
  parseInboxView,
} from "@/app/(app)/[emailAccountId]/mail/mail-account-url";
import { redirectToSafeUrl } from "@/utils/redirect";
import { getInboxZeroDesktopApp } from "@/utils/desktop-app";
import { LoadingMiniSpinner } from "@/components/Loading";
import { LoadingContent } from "@/components/LoadingContent";
import { ErrorDisplay } from "@/components/ErrorDisplay";
import { Button } from "@/components/ui/button";
import { useTeamCommentsAvailable } from "@/components/team-comments/use-team-comments-available";
import { getEmailMessageCellActions } from "@/components/EmailMessageCellActions";
import type { ThreadsQuery } from "@/utils/threads/validation";
import { getConversationSubject } from "@/utils/email/subject";
import { printMessages } from "@/app/(app)/[emailAccountId]/mail/print-messages";
import { copyMessages } from "@/app/(app)/[emailAccountId]/mail/copy-messages";
import { setLastEmailAccountAction } from "@/utils/actions/email-account-cookie";
import {
  isMailPerformanceSampled,
  recordAccountSwitchLatency,
} from "@/utils/analytics/mail-performance";
import { scheduleAfterPageLoad } from "@/utils/schedule-after-page-load";

// Module-level so an "empty" reader doesn't hand children a new array each render.
const NO_MESSAGES: ThreadMessage[] = [];
const ASSISTANT_SELECTION_WAIT_MS = 15_000;
const NO_LABELS = {};

/**
 * Owns the mail screen's URL, thread list, selection, and triage state, and
 * composes the sidebar, list, and reader from memoized parts. J/K and engine
 * snapshots re-render this component, so everything passed down is kept
 * referentially stable and only the parts whose inputs changed re-render.
 */
export function MailShell() {
  const { i18n, t } = useLingui();
  const router = useRouter();
  const { emailAccount, emailAccountId, userEmail, provider } = useAccount();
  const { data: accountsData } = useAccounts();
  const isGoogle = isGoogleProvider(provider);
  const isOutlook = isMicrosoftProvider(provider);
  const { userLabels } = useEmailLabels();
  const { userLabels: allLabels } = useLabels();
  const { folders } = useFolders(provider);
  const { data: settings, mutate: mutateSettings } = useMailSettings();
  const { toggleSidebar, state: sidebarState } = useSidebar();
  const setPalettePage = useSetAtom(commandPalettePageAtom);
  const isPaletteOpen = useAtomValue(commandPaletteOpenAtom);
  const isHelpOpen = useAtomValue(shortcutsDialogOpenAtom);
  const setIsHelpOpen = useSetAtom(shortcutsDialogOpenAtom);
  const senderCommandContext = useAtomValue(senderCommandContextAtom);
  const setMailCommandContext = useSetAtom(mailCommandContextAtom);
  // The side panel viewer owns the triage keys while it's open, so this screen
  // stands down rather than both archiving the same keystroke.
  const { threadId: sidePanelThreadId } = useDisplayedEmail();
  const [preview, setPreview] = useAtom(mailPreviewAtom);
  // A preview opened under another account can't load in this one.
  const previewThreadId =
    preview?.emailAccountId === emailAccountId ? preview.threadId : null;
  const setMailScreenMounted = useSetAtom(mailScreenMountedAtom);
  const client = useOptionalMailClient();

  const [openThreadQuery, setOpenThreadQuery] = useQueryStates({
    "thread-id": parseAsString,
    "thread-account-id": parseAsString,
  });
  const openThreadId = openThreadQuery["thread-id"];
  const openThreadAccountId = openThreadQuery["thread-account-id"];
  const [activeSplitId, setActiveSplitId] = useQueryState("split");
  const [accountScope, setAccountScope] = useQueryState("accountScope");
  const [scopeType, setScopeType] = useQueryState("type");
  const [scopeLabelId, setScopeLabelId] = useQueryState("labelId");
  const [scopeFolderId, setScopeFolderId] = useQueryState("folderId");
  const [searchParam, setSearchParam] = useQueryState("q");
  const [setupParam, setSetupParam] = useQueryState("setup");
  const [listFilterParam, setListFilter] = useQueryState("filter");

  const [focusedIndex, setFocusedIndex] = useState(0);
  // Counts row cursor moves the user made (J/K, clicks, Enter), so an action
  // can tell them apart from the list re-anchoring its cursor as rows leave.
  const userFocusMoves = useRef(0);
  const [isDesktopApp, setIsDesktopApp] = useState(false);
  // The tab the user just picked, shown as selected while its inbox loads.
  // `null` is All; `undefined` means no switch is in flight.
  const [pendingAccountId, setPendingAccountId] = useState<string | null>();
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isMailNavOpen, setIsMailNavOpen] = useState(false);
  const [isListScrolled, setIsListScrolled] = useState(false);
  const [labelPicker, setLabelPicker] = useState<{
    mode: "label" | "move" | "go";
    source: "reader" | "context";
    threadKeys: string[];
    targets: ThreadSelection[];
  } | null>(null);
  const [splitPickerThreads, setSplitPickerThreads] = useState<
    SenderThread[] | null
  >(null);
  const [replyToMessageId, setReplyToMessageId] = useState<string>();
  const [forwardToMessageId, setForwardToMessageId] = useState<string>();
  // Enter and A reply to everyone, R to the sender only.
  const [replyAllRequested, setReplyAllRequested] = useState(false);
  // Counts reply requests, so pressing R or A again on the same message
  // reopens a dismissed reply or switches an open one between the modes.
  const [replyRequestId, setReplyRequestId] = useState(0);
  const pendingComposeRequest = useRef<PendingComposeRequest | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pendingSearchFocusRef = useRef(false);

  useEffect(() => {
    setIsDesktopApp(Boolean(getInboxZeroDesktopApp()));
  }, []);

  const isAllAccounts = accountScope === "all";
  // Each email opened or closed gets its own history entry, so Back returns to
  // it. Corrections that only undo or rename the current entry replace it, as
  // does any call that leaves the open email unchanged.
  const setOpenThread = useCallback(
    (
      selection: ThreadSelection | null,
      { history = "push" }: { history?: "push" | "replace" } = {},
    ) => {
      setIsMenuOpen(false);
      const threadId = selection?.threadId ?? null;
      const threadAccountId =
        isAllAccounts && selection ? selection.emailAccountId : null;
      const changesThread =
        threadId !== openThreadId || threadAccountId !== openThreadAccountId;
      return setOpenThreadQuery(
        { "thread-id": threadId, "thread-account-id": threadAccountId },
        { history: changesThread ? history : "replace" },
      );
    },
    [isAllAccounts, openThreadId, openThreadAccountId, setOpenThreadQuery],
  );
  const combinedAccounts = useMemo(
    () =>
      (accountsData?.emailAccounts ?? [])
        .filter(
          (emailAccount) =>
            emailAccount.includeInAllAccounts &&
            emailAccount.account.disconnectedAt === null,
        )
        .map(({ id, email, name, image }) => ({
          id,
          email,
          name,
          image,
        })),
    [accountsData?.emailAccounts],
  );
  const layout: MailLayoutMode =
    settings?.layout === MailLayout.SPLIT ? "split" : "list";
  const expandedPreview = settings?.expandedPreview ?? false;
  const bundleInbox = settings?.bundleInbox ?? false;
  const groupBySender = settings?.groupBySender ?? true;

  // Written through the SWR cache rather than mirrored in local state, so the
  // preference has one source of truth and every reader sees the new value.
  const updatePreferences = useCallback(
    (preferences: UpdateMailPreferencesBody) => {
      if (!settings) return;
      const loadedSettings = settings;

      return mutateSettings(
        async (current) => {
          const result = await updateMailPreferencesAction(
            emailAccountId,
            preferences,
          );
          // Thrown so SWR rolls the optimistic value back rather than leaving
          // the UI showing a preference the server never accepted.
          if (result?.serverError || result?.validationErrors)
            throw new Error(getActionErrorMessage(result));
          return { ...(current ?? loadedSettings), ...preferences };
        },
        {
          optimisticData: (current) => ({
            ...(current ?? loadedSettings),
            ...preferences,
          }),
          revalidate: false,
          rollbackOnError: true,
        },
      ).catch((error) => {
        toast.error(
          error instanceof Error ? error.message : t`Couldn't save that`,
        );
      });
    },
    [emailAccountId, mutateSettings, settings, t],
  );

  const toggleLayout = useCallback(
    () =>
      updatePreferences({
        layout: layout === "split" ? MailLayout.LIST : MailLayout.SPLIT,
      }),
    [layout, updatePreferences],
  );

  const togglePreview = useCallback(
    () => updatePreferences({ expandedPreview: !expandedPreview }),
    [expandedPreview, updatePreferences],
  );

  const toggleBundleInbox = useCallback(async () => {
    const enabling = !bundleInbox;
    await updatePreferences({ bundleInbox: enabling });
    // Turning bundling on picks default splits on the server.
    if (enabling) mutateSettings();
  }, [bundleInbox, mutateSettings, updatePreferences]);

  const toggleGroupBySender = useCallback(
    () => updatePreferences({ groupBySender: !groupBySender }),
    [groupBySender, updatePreferences],
  );

  // A sidebar selection scopes the whole list, which replaces the split tabs —
  // splits are a way of slicing the inbox, not of slicing an arbitrary view.
  // Resolved once so the tab bar and the fetched rows can't disagree.
  const scopeQuery: ThreadsQuery | null = useMemo(() => {
    if (scopeLabelId) return { labelId: scopeLabelId };
    if (scopeFolderId) return { folderId: scopeFolderId };
    if (scopeType && scopeType !== "inbox")
      return mailTypeToThreadsQuery(scopeType);
    return null;
  }, [scopeFolderId, scopeLabelId, scopeType]);
  const isScoped = !isAllAccounts && scopeQuery !== null;

  const searchEditIdentity = JSON.stringify([
    emailAccountId,
    isAllAccounts,
    searchParam,
    scopeType,
    scopeLabelId,
    scopeFolderId,
    // Opening setup drops a typed search, which would hide the tabs it previews.
    setupParam,
  ]);
  const [searchDraft, setSearchDraft] = useState<{
    identity: string;
    value: string;
  }>();
  if (searchDraft && searchDraft.identity !== searchEditIdentity)
    setSearchDraft(undefined);
  const searchValue =
    (searchDraft?.identity === searchEditIdentity
      ? searchDraft.value
      : searchParam) ?? "";
  const searchQuery = searchValue.trim() || null;
  // Scheduled sends live in our own database, so this view has no thread
  // list to fetch.
  const isScheduledView =
    !isAllAccounts && !searchQuery && scopeType === MAIL_SCHEDULED_TYPE;
  // Snoozes are kept on the server, so this view also skips the thread list.
  const isRemindersView =
    !isAllAccounts && !searchQuery && scopeType === MAIL_REMINDERS_TYPE;
  const [settledSearch, setSettledSearch] = useState(searchQuery);
  useEffect(() => {
    const timeout = setTimeout(() => setSettledSearch(searchQuery), 250);
    return () => clearTimeout(timeout);
  }, [searchQuery]);
  const searchSettled = !searchQuery || searchQuery === settledSearch;
  const setSearch = useCallback(
    (value: string) => {
      setSearchDraft(undefined);
      setSettledSearch(value.trim() || null);
      return setSearchParam(value.trim() || null);
    },
    [setSearchParam],
  );
  const onSearchChange = useCallback(
    (value: string) => setSearchDraft({ identity: searchEditIdentity, value }),
    [searchEditIdentity],
  );
  // Picking the view that's already open leaves the URL unchanged, so an
  // unsubmitted search would otherwise keep filtering the list.
  const discardSearchDraft = useCallback(() => setSearchDraft(undefined), []);

  const combinedLabelSplits = useMemo(
    () => getPortableLabelSplits(settings?.splits ?? [], userLabels),
    [settings?.splits, userLabels],
  );

  const splits = useMemo(() => {
    // Stored names stay as the user saved them; only the tabs the app adds
    // itself are translated.
    const getDisplayName = (split: MailSplit) => {
      if (isDefaultAllMailSplit(split)) return t`All`;
      const { name } = split;
      if (isGoogle && name.trim().toLowerCase() === "other")
        return t`${name} (custom)`;
      return name;
    };
    return [
      ...(settings?.splits ?? []).map((split) => ({
        ...split,
        name: getDisplayName(split),
        // Exclusions are served for Gmail only, the same limit as Other.
        hideFromAll: isGoogle && !isAllAccounts && split.hideFromAll,
      })),
      ...(isGoogle && !isAllAccounts
        ? [
            {
              id: OTHER_SPLIT_ID,
              name: t`Other`,
              matchAll: true,
              filters: [],
              hideFromAll: false,
            },
          ]
        : []),
    ].filter(
      (split) =>
        !isAllAccounts ||
        split.filters.every(
          (filter) => filter.kind === MailSplitFilterKind.UNREAD,
        ) ||
        combinedLabelSplits.some((portable) => portable.id === split.id),
    );
  }, [settings?.splits, isAllAccounts, combinedLabelSplits, isGoogle, t]);
  const splitTabs = useMemo(
    () =>
      splits.map((split) => ({
        ...split,
        deletable: split.filters.length > 0,
        reorderable: split.id !== "all" && split.id !== OTHER_SPLIT_ID,
        bundleEligible:
          !split.hideFromAll &&
          split.id !== OTHER_SPLIT_ID &&
          isBundleEligibleSplit(split),
      })),
    [splits],
  );
  const showSplitTabs = !isScoped && !searchQuery;
  const canShowSetup = showSplitTabs && !isAllAccounts && !!settings;
  const allSplit = splits.find(
    (split) => !split.filters.length && split.id !== OTHER_SPLIT_ID,
  );
  const allSplitId = allSplit?.id;
  const canEditAll = canShowSetup && isGoogle && !!allSplitId;
  const editAllOnly = canEditAll && setupParam === "all";
  const isSetupOpen =
    canShowSetup &&
    (editAllOnly ||
      (setupParam !== null && setupParam !== "all") ||
      settings.setup === MailSetupState.PENDING);
  const activeSplit =
    (editAllOnly ? allSplit : undefined) ??
    splits.find((split) => split.id === activeSplitId) ??
    splits.find((split) => split.id === settings?.defaultSplitId) ??
    splits[0];
  const displayedActiveSplitId = activeSplit?.id ?? null;
  const activeCombinedLabelNames = combinedLabelSplits.find(
    (split) => split.id === displayedActiveSplitId,
  )?.labelNames;
  // Superhuman's Shift+U / Shift+S / Shift+I narrow the view being shown.
  // Scheduled and Reminders are not thread queries, so a filter means nothing
  // there and a stale one in the address is ignored.
  const canFilterList =
    !isAllAccounts && !searchQuery && !isScheduledView && !isRemindersView;
  const listFilter = canFilterList ? parseListFilter(listFilterParam) : null;
  const query: ThreadsQuery = useMemo(() => {
    // Search overrides split/scope and covers the whole mailbox, matching
    // what Gmail's and Outlook's own search boxes do by default.
    if (searchQuery) return { q: searchQuery };
    const viewQuery: ThreadsQuery =
      scopeQuery ??
      (activeSplit
        ? splitToThreadsQuery(activeSplit, splits)
        : { type: "inbox" });
    return withListFilter(viewQuery, listFilter);
  }, [searchQuery, scopeQuery, activeSplit, splits, listFilter]);

  const accountThreadState = useMailThreads({
    emailAccountId,
    query,
    enabled:
      !isAllAccounts && searchSettled && !isScheduledView && !isRemindersView,
  });
  const combinedThreadState = useCombinedMailThreads({
    accounts: combinedAccounts,
    emailAccountId,
    enabled: isAllAccounts && searchSettled,
    isUnread:
      !searchQuery &&
      !!activeSplit?.filters.length &&
      activeSplit.filters.every(
        (filter) => filter.kind === MailSplitFilterKind.UNREAD,
      ),
    labelNames: searchQuery ? undefined : activeCombinedLabelNames,
    searchQuery: searchQuery ?? undefined,
  });
  const { labelsByAccount } = combinedThreadState;
  const splitCountAccountIds = useMemo(
    () =>
      isAllAccounts
        ? combinedAccounts.map((account) => account.id)
        : [emailAccountId],
    [combinedAccounts, emailAccountId, isAllAccounts],
  );
  const {
    threads: remoteThreads,
    isLoading,
    error,
    hasMore,
    isLoadingMore,
    loadMore,
    refetch: refetchThreadList,
  } = isAllAccounts ? combinedThreadState : accountThreadState;
  const { isSyncing } = isAllAccounts
    ? combinedThreadState
    : accountThreadState;
  const { threads: listedThreads, archive: optimisticArchive } =
    useOptimisticArchive(
      searchSettled ? remoteThreads : EMPTY_SEARCH_THREADS,
      isAllAccounts ? !searchQuery : threadListQueryRequiresInbox(query),
      JSON.stringify([emailAccountId, isAllAccounts]),
    );
  // Bundles fold the inbox's tabs. Search, the combined inbox and other
  // mailboxes like Sent or Archive list mail as it is.
  const viewedSplit =
    !isAllAccounts && !searchQuery && !scopeQuery ? activeSplit : undefined;
  const [expandedBundleIds, setExpandedBundleIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const toggleBundle = useCallback((bundleId: string) => {
    setExpandedBundleIds((current) => {
      const next = new Set(current);
      if (!next.delete(bundleId)) next.add(bundleId);
      return next;
    });
  }, []);
  const { rows: threads, rowBundles } = useMemo(
    () =>
      (bundleInbox || groupBySender) && viewedSplit
        ? bundleInboxThreads({
            threads: listedThreads,
            splits: settings?.splits ?? [],
            viewedSplitId: viewedSplit.id,
            bundleSplits: bundleInbox,
            groupBySender,
            userEmail,
            expandedBundleIds,
            // A sign-in code is wanted now, so it never waits inside a bundle.
            keepVisible: (thread) => isOtpThread(thread, userLabels),
          })
        : { rows: listedThreads, rowBundles: undefined },
    [
      bundleInbox,
      groupBySender,
      viewedSplit,
      listedThreads,
      settings?.splits,
      userEmail,
      expandedBundleIds,
      userLabels,
    ],
  );
  const searchViewIdentity = JSON.stringify([
    emailAccountId,
    isAllAccounts,
    searchQuery,
  ]);
  const orderedIds = useStableOrderedIds(threads);
  const isInboxReady =
    Boolean(accountsData) &&
    Boolean(settings) &&
    searchSettled &&
    (threads.length > 0 || (!isLoading && !isSyncing));
  useEffect(() => {
    if (isInboxReady)
      getInboxZeroDesktopApp()?.signalInboxReady?.(emailAccountId);
  }, [emailAccountId, isInboxReady]);
  const accountIdsKey = accountsData?.emailAccounts
    .map((account) => account.id)
    .join(",");
  useEffect(() => {
    const warmInboxes = getInboxZeroDesktopApp()?.warmInboxes;
    if (!warmInboxes || !isInboxReady || !accountIdsKey) return;
    const accountIds = accountIdsKey.split(",");
    // With one account there are no tabs to switch to, and the shell closes
    // the inboxes it kept, such as of an account just removed.
    if (accountIds.length < 2) {
      warmInboxes([]);
      return;
    }
    // Every tab is kept loaded so a click only swaps views. Waiting for idle
    // keeps the background loads out of this inbox's first interactions.
    return scheduleAfterPageLoad(
      () =>
        warmInboxes([
          `/${emailAccountId}/mail?accountScope=all`,
          ...accountIds.map((accountId) => `/${accountId}/mail`),
        ]),
      { fallbackDelay: 500, idleTimeout: 2000 },
    );
  }, [accountIdsKey, emailAccountId, isInboxReady]);
  useEffect(
    () =>
      getInboxZeroDesktopApp()?.onInboxShown?.(({ requestedAt, warm }) => {
        setPendingAccountId(undefined);
        // Without a request time the inbox came on screen another way.
        if (requestedAt === undefined || !isMailPerformanceSampled()) return;
        // The frame after the one that shows the inbox has painted it.
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            recordAccountSwitchLatency(Date.now() - requestedAt, {
              warm: Boolean(warm),
            }),
          ),
        );
      }),
    [],
  );
  const previousSearchFocus = useRef<
    ReturnType<typeof getSearchFocus> | undefined
  >(undefined);
  useLayoutEffect(() => {
    const next = getSearchFocus({
      previous: previousSearchFocus.current,
      view: searchQuery ? searchViewIdentity : null,
      focusedIndex,
      orderedIds,
    });
    previousSearchFocus.current = next;
    if (next.index !== focusedIndex) setFocusedIndex(next.index);
  }, [orderedIds, focusedIndex, searchQuery, searchViewIdentity]);
  let emptyListMessage: ReactNode;
  if (isSyncing) {
    emptyListMessage = (
      <span className="inline-flex items-center gap-2">
        <LoadingMiniSpinner />
        <Trans>Syncing your mail…</Trans>
      </span>
    );
  } else if (searchQuery) {
    emptyListMessage = t`No emails found`;
  } else if (!scopeQuery) {
    emptyListMessage = (
      <InboxZeroCelebration
        splitName={activeSplit?.id === "all" ? undefined : activeSplit?.name}
      />
    );
  }

  const selection = useThreadSelection(orderedIds);

  const clampIndex = useCallback(
    (index: number) =>
      Math.min(Math.max(0, index), Math.max(0, threads.length - 1)),
    [threads.length],
  );
  const openThreadSelection = useMemo<ThreadSelection | null>(() => {
    if (!openThreadId) return null;
    const ownerEmailAccountId = isAllAccounts
      ? openThreadAccountId
      : emailAccountId;
    if (!ownerEmailAccountId) return null;
    return {
      emailAccountId: ownerEmailAccountId,
      threadId: openThreadId,
    };
  }, [emailAccountId, isAllAccounts, openThreadAccountId, openThreadId]);
  const openThreadKey = isAllAccounts
    ? getThreadSelectionKey(openThreadSelection)
    : openThreadId;
  const readerEmailAccount = openThreadSelection
    ? openThreadSelection.emailAccountId === emailAccountId
      ? emailAccount
      : accountsData?.emailAccounts.find(
          (account) => account.id === openThreadSelection.emailAccountId,
        )
    : emailAccount;
  const clampedIndex = getActiveThreadIndex({
    threadIds: orderedIds,
    focusedIndex,
    openThreadId: openThreadKey,
  });
  const focusedThread = threads[clampedIndex];
  const openThread = openThreadKey
    ? listedThreads.find((thread) => getListThreadKey(thread) === openThreadKey)
    : undefined;
  const readAttemptedForOpenThread = useRef<string | null>(null);
  const warmThread = useWarmNeighbourThreads({
    threads,
    activeThreadKey:
      openThreadKey ?? (focusedThread ? getListThreadKey(focusedThread) : null),
    emailAccountId,
  });

  // Defer the pair as one value: rendering a new id with the previous account
  // would be worse than fetching eagerly when J/K moves between account rows.
  const deferredReaderSelection = useDeferredValue(openThreadSelection);
  const readerThreadKey = getThreadSelectionKey(deferredReaderSelection);
  const openReaderThreadKey = getThreadSelectionKey(openThreadSelection);
  useLayoutEffect(() => {
    if (openReaderThreadKey) setIsMenuOpen(false);
  }, [openReaderThreadKey]);
  const readerSelectionSettled = readerThreadKey === openReaderThreadKey;
  const [visibleReaderThreadKey, setVisibleReaderThreadKey] =
    useState<string>();
  useMailPerformanceTelemetry({
    openThreadKey: openReaderThreadKey,
    visibleThreadKey: visibleReaderThreadKey,
  });
  const {
    data: openThreadData,
    error: openThreadError,
    isLoading: isOpenThreadLoading,
    mutate: refetchOpenThread,
    localAvailability: openThreadLocalAvailability,
  } = useThread(
    {
      id: deferredReaderSelection?.threadId ?? null,
      emailAccountId: deferredReaderSelection?.emailAccountId,
    },
    { includeDrafts: true, localMail: true },
  );
  // Withheld until the deferred id catches up, so a fast J/K can't pair the new
  // thread's header with the previous thread's body.
  const openMessages = readerSelectionSettled
    ? (openThreadData?.thread.messages ?? NO_MESSAGES)
    : NO_MESSAGES;
  const { setAmbientContext, setMailView, setMailScreenActionHandler } =
    useChatActions();
  const hiddenDraftMessageIds = useHiddenDraftMessageIds(emailAccountId);
  const currentChatMessage =
    openThreadSelection?.emailAccountId === emailAccountId && !openThreadError
      ? latestShownMessage(openMessages, hiddenDraftMessageIds)
      : undefined;
  useEffect(() => {
    const parsedContext = currentChatMessage
      ? emailMessageContextSchema.safeParse({
          type: "email",
          message: currentChatMessage,
        })
      : null;
    setAmbientContext(parsedContext?.success ? parsedContext.data : null);
    return () => setAmbientContext(null);
  }, [currentChatMessage, setAmbientContext]);
  const openExternalUrl = useMemo(() => {
    const message = openMessages.at(-1);
    if (!message || !readerEmailAccount) return;
    return getEmailMessageCellActions({
      externalUrl: message.externalUrl,
      messageId: message.id,
      provider: readerEmailAccount.account.provider,
      threadId: message.threadId,
      userEmail: readerEmailAccount.email,
    })?.openUrl;
  }, [openMessages, readerEmailAccount]);
  const translateThread = useTranslateThread();
  const readerEmailAccountId = readerEmailAccount?.id;
  const translateOpenThread = useMemo(() => {
    const threadId = openMessages.at(-1)?.threadId;
    const messageIds = openMessages
      .filter((message) => !message.labelIds?.includes(GmailLabel.DRAFT))
      .map((message) => message.id);
    if (!readerEmailAccountId || !threadId || !messageIds.length) return;
    return () => {
      translateThread({
        emailAccountId: readerEmailAccountId,
        threadId,
        messageIds,
      });
    };
  }, [openMessages, readerEmailAccountId, translateThread]);
  const readerEmail = readerEmailAccount?.email;
  const lastReceivedMessage = useMemo(() => {
    if (!readerEmail) return null;
    return (
      openMessages.findLast(
        (message) =>
          !message.labelIds?.includes(GmailLabel.DRAFT) &&
          !isSameEmailAddress(message.headers.from, readerEmail),
      ) ?? null
    );
  }, [openMessages, readerEmail]);
  const printOpenThread = useMemo(() => {
    const messages = openMessages.filter(
      (message) => !message.labelIds?.includes(GmailLabel.DRAFT),
    );
    if (!messages.length) return;
    return () =>
      printMessages({
        subject: getConversationSubject(messages) ?? "",
        messages,
        i18n,
      });
  }, [i18n, openMessages]);
  const copyOpenThread = useMemo(() => {
    // The reader keeps showing the previous thread until the next one renders.
    if (openReaderThreadKey !== visibleReaderThreadKey) return;
    const messages = openMessages.filter(
      (message) => !message.labelIds?.includes(GmailLabel.DRAFT),
    );
    if (!messages.length) return;
    return async () => {
      try {
        await copyMessages({
          subject: getConversationSubject(messages) ?? "",
          messages,
          i18n,
        });
        toastSuccess({ description: t`Email copied` });
      } catch {
        toastError({ description: t`Unable to copy this email` });
      }
    };
  }, [i18n, openMessages, openReaderThreadKey, t, visibleReaderThreadKey]);
  const teamCommentsAvailable = useTeamCommentsAvailable(readerEmailAccountId);
  const openTeamComments = useMemo(
    () =>
      // The listener mounts with the thread's messages, so an earlier request
      // would be dropped.
      openThreadId &&
      readerSelectionSettled &&
      openMessages.length > 0 &&
      teamCommentsAvailable
        ? () => document.dispatchEvent(new Event("team-comments:open"))
        : undefined,
    [
      openThreadId,
      readerSelectionSettled,
      openMessages.length,
      teamCommentsAvailable,
    ],
  );
  const readerTarget = useMemo(() => {
    if (!openThreadKey || !openThreadSelection || !readerSelectionSettled)
      return;
    const messageIds = [...new Set(openMessages.map((message) => message.id))];
    if (!messageIds.length) return;
    return {
      emailAccountId: openThreadSelection.emailAccountId,
      key: openThreadKey,
      labelIds: [
        ...new Set(openMessages.flatMap((message) => message.labelIds ?? [])),
      ],
      messageIds,
      threadId: openThreadSelection.threadId,
    };
  }, [
    openMessages,
    openThreadKey,
    openThreadSelection,
    readerSelectionSettled,
  ]);
  const actionTargets = useMemo(() => {
    // Navigation can outpace the visible reader; do not act on an unseen email.
    if (
      openReaderThreadKey &&
      openReaderThreadKey !== visibleReaderThreadKey &&
      !selection.hasSelection
    )
      return [];
    const listTargets = listedThreads.map((thread) => ({
      key: getListThreadKey(thread),
      messages: thread.messages,
      selection: getListThreadSelection(thread, emailAccountId),
    }));
    const openTarget =
      openThreadKey && openThreadSelection && (openThread || readerTarget)
        ? {
            key: openThreadKey,
            messages: openThread?.messages ?? openMessages,
            selection: openThreadSelection,
          }
        : undefined;

    const targets = resolveThreadActionTargets({
      focusedKey: focusedThread ? getListThreadKey(focusedThread) : undefined,
      listTargets,
      openTarget,
      selectedKeys: [...selection.selectedIds],
    });
    if (!rowBundles) return targets;
    // A collapsed bundle row acts on every thread it stands for.
    const targetsByKey = new Map(
      listTargets.map((target) => [target.key, target]),
    );
    return [
      ...new Map(
        targets
          .flatMap((target) => {
            const bundleRow = rowBundles.get(target.key);
            // An open email acts alone only when it's the implicit target;
            // a selected bundle row always means the whole bundle.
            if (
              bundleRow?.kind !== "collapsed" ||
              (target.key === openThreadKey && !selection.hasSelection)
            )
              return [target];
            return bundleRow.bundle.threads.flatMap((thread) => {
              const memberTarget = targetsByKey.get(getListThreadKey(thread));
              return memberTarget ? [memberTarget] : [];
            });
          })
          .map((target) => [target.key, target]),
      ).values(),
    ];
  }, [
    listedThreads,
    rowBundles,
    emailAccountId,
    focusedThread,
    openReaderThreadKey,
    visibleReaderThreadKey,
    selection.hasSelection,
    openMessages,
    openThread,
    openThreadKey,
    openThreadSelection,
    readerTarget,
    selection.selectedIds,
  ]);
  // Undo brings the thread back into the list, so return focus to it, and to
  // the reader if one is showing, rather than leaving it where archive advanced.
  const [restoredFocusKey, setRestoredFocusKey] = useState<string>();
  // Archiving the last row closes the reader, so the open state has to be
  // remembered from before the action rather than read at undo time.
  const removedOpenThreadKeyRef = useRef<string | null>(null);
  const focusRestoredThread = useStableCallback(
    (targets: ThreadActionTarget[]) => {
      const wasOpen = targets.find(
        (target) => target.key === removedOpenThreadKeyRef.current,
      );
      const target = wasOpen ?? targets[0];
      if (!target) return;
      const selection = {
        emailAccountId: target.emailAccountId,
        threadId: target.threadId,
      };
      setRestoredFocusKey(
        isAllAccounts
          ? (getThreadSelectionKey(selection) ?? undefined)
          : selection.threadId,
      );
      if (wasOpen || layout === "split" || openThreadId) {
        setReplyToMessageId(undefined);
        setForwardToMessageId(undefined);
        setOpenThread(selection);
      }
    },
  );
  useLayoutEffect(() => {
    if (!restoredFocusKey) return;
    const index = orderedIds.indexOf(restoredFocusKey);
    if (index < 0) return;
    setFocusedIndex(index);
    setRestoredFocusKey(undefined);
  }, [orderedIds, restoredFocusKey]);
  const {
    applyLabel,
    removeLabels,
    archive,
    moveToFolder,
    moveToInbox,
    trash,
    markSpam,
    setReadState,
    setStarredState,
    snooze,
    undo,
    waitForPendingUndoable,
  } = useThreadActions({
    emailAccountId,
    onRestore: focusRestoredThread,
    readerTarget,
    // Collapsed bundles hide their threads from the rows, not from actions.
    threads: listedThreads,
  });
  const markRead = useCallback(
    (threadKeys: string[]) => setReadState(threadKeys, true, false),
    [setReadState],
  );
  const composeTargetMessageId = getComposeTargetMessageId(openMessages);
  const openReply = useCallback((messageId: string, replyAll: boolean) => {
    setForwardToMessageId(undefined);
    setReplyAllRequested(replyAll);
    setReplyToMessageId(messageId);
    setReplyRequestId((id) => id + 1);
  }, []);
  const requestReaderReply = useCallback(
    (replyAll: boolean) => {
      const messageId = composeTargetMessageId;
      if (messageId) {
        pendingComposeRequest.current = null;
        openReply(messageId, replyAll);
        return;
      }

      if (openReaderThreadKey) {
        pendingComposeRequest.current = {
          mode: "reply",
          threadKey: openReaderThreadKey,
          replyAll,
        };
      }
    },
    [composeTargetMessageId, openReaderThreadKey, openReply],
  );

  const requestReaderForward = useCallback(() => {
    const messageId = composeTargetMessageId;
    if (messageId) {
      pendingComposeRequest.current = null;
      setReplyToMessageId(undefined);
      setForwardToMessageId(messageId);
      return;
    }

    if (openReaderThreadKey) {
      pendingComposeRequest.current = {
        mode: "forward",
        threadKey: openReaderThreadKey,
      };
    }
  }, [composeTargetMessageId, openReaderThreadKey]);

  useEffect(() => {
    const pendingRequest = pendingComposeRequest.current;
    if (!pendingRequest) return;
    const outcome = resolvePendingComposeRequest(pendingRequest, {
      openThreadKey: openReaderThreadKey,
      settled: readerSelectionSettled,
      messageId: composeTargetMessageId,
    });
    if (outcome.kind === "wait") return;
    pendingComposeRequest.current = null;
    if (outcome.kind === "reply") {
      openReply(outcome.messageId, outcome.replyAll);
    } else if (outcome.kind === "forward") {
      setReplyToMessageId(undefined);
      setForwardToMessageId(outcome.messageId);
    }
  }, [
    composeTargetMessageId,
    openReaderThreadKey,
    openReply,
    readerSelectionSettled,
  ]);

  // Let the fetched snapshot decide the initial read state. Once marking has
  // been attempted, the optimistically patched row is the copy that stays in
  // step while the fetched snapshot may still be stale.
  const initialReadStateMessages = openMessages.length
    ? openMessages
    : (openThread?.messages ?? openMessages);
  const readStateMessages =
    readAttemptedForOpenThread.current === openThreadKey
      ? (openThread?.messages ?? openMessages)
      : initialReadStateMessages;
  const isOpenThreadUnread = isThreadUnread(readStateMessages);

  const labelHref = useCallback(
    (labelId: string) =>
      prefixPath(
        openThreadSelection?.emailAccountId ?? emailAccountId,
        getMailNavPath({ kind: "label", labelId }),
      ),
    [emailAccountId, openThreadSelection?.emailAccountId],
  );

  const getOpenThreadKey = useStableCallback(() => openThreadKey);
  const getFocusedIndex = useStableCallback(() => focusedIndex);
  // Which list is showing, so an action can tell that the user went to
  // another mailbox, label or search while it was pending.
  const listViewKey = isAllAccounts
    ? `all-accounts:${searchQuery ?? displayedActiveSplitId}`
    : JSON.stringify(query);
  const getListView = useStableCallback(() =>
    JSON.stringify([scopeType, scopeLabelId, scopeFolderId, listViewKey]),
  );
  /** Where the reader landed: an opened row, a bundle row it closed on, or nothing. */
  const advanceReaderPast = useStableCallback(
    (
      currentThreadKey: string,
      removedThreadKeys: string[],
    ): { openedKey: string } | { bundleIndex: number } | null => {
      const nextThread = getNextThreadAfterRemoval({
        threadIds: orderedIds,
        currentThreadId: currentThreadKey,
        currentThreadIndex: focusedIndex,
        removedThreadIds: removedThreadKeys,
      });
      setFocusedIndex(nextThread?.index ?? 0);
      const nextRow = threads.find(
        (thread) => getListThreadKey(thread) === nextThread?.id,
      );
      // A bundle row is not one email, so the reader closes on it.
      const opensRow =
        nextRow &&
        rowBundles?.get(getListThreadKey(nextRow))?.kind !== "collapsed";
      // The removed email is leaving the list, and a failed action rolls back
      // by replacing too, so the history never holds it twice.
      setOpenThread(
        opensRow ? getListThreadSelection(nextRow, emailAccountId) : null,
        { history: "replace" },
      );
      if (opensRow) return { openedKey: getListThreadKey(nextRow) };
      return nextRow && nextThread ? { bundleIndex: nextThread.index } : null;
    },
  );
  const runOn = useStableCallback(
    async (
      action: (ids: string[]) => Promise<string[]>,
      removeFromList: boolean,
      autoAdvanceReader = false,
      target?:
        | { source: "reader"; key: string }
        | { source: "selection"; keys: string[] },
    ): Promise<RunOnResult | undefined> => {
      const ids =
        target?.source === "reader"
          ? [target.key]
          : (target?.keys ?? actionTargets.map((thread) => thread.key));
      if (!ids.length) return;
      const hadSelection = selection.hasSelection;
      const focusMovesAtStart = userFocusMoves.current;
      const listViewAtStart = getListView();
      const removedOpenThreadKey =
        removeFromList && openThreadKey && ids.includes(openThreadKey)
          ? openThreadKey
          : null;
      if (removedOpenThreadKey) {
        removedOpenThreadKeyRef.current = removedOpenThreadKey;
      }
      // Advance before the list drops the row, so focus moves straight to
      // the next row instead of briefly landing on none.
      const advancedTo =
        removedOpenThreadKey && autoAdvanceReader
          ? advanceReaderPast(removedOpenThreadKey, ids)
          : null;
      const queuedThreadKeys = await action(ids);
      const queuedOpenThread =
        removedOpenThreadKey !== null &&
        queuedThreadKeys.includes(removedOpenThreadKey);
      const listViewAfter = getListView();
      // If it didn't queue, go back, unless the user has since moved on.
      // A reader closed on a bundle row has stayed put while focus has too;
      // one closed for any other reason can't tell staying from leaving.
      const stayedWhereAdvanced =
        advancedTo !== null &&
        listViewAfter === listViewAtStart &&
        ("openedKey" in advancedTo
          ? getOpenThreadKey() === advancedTo.openedKey
          : getOpenThreadKey() === null &&
            getFocusedIndex() === advancedTo.bundleIndex);
      // Whether the user went somewhere else while the action ran. The list
      // re-anchors the focused row as rows leave, so only the user's own
      // cursor moves count, and only while no reader was open.
      let userMovedOn: boolean;
      if (removedOpenThreadKey && autoAdvanceReader)
        userMovedOn = advancedTo
          ? !stayedWhereAdvanced
          : getOpenThreadKey() !== null || listViewAfter !== listViewAtStart;
      else
        userMovedOn = didUserMoveOnDuringAction({
          openThreadKeyBefore: openThreadKey,
          openThreadKeyAfter: getOpenThreadKey(),
          focusMovesBefore: focusMovesAtStart,
          focusMovesAfter: userFocusMoves.current,
          listViewBefore: listViewAtStart,
          listViewAfter,
        });
      const result: RunOnResult = { queuedThreadKeys, userMovedOn };
      if (removedOpenThreadKey && !queuedOpenThread && stayedWhereAdvanced) {
        setFocusedIndex(focusedIndex);
        setOpenThread(openThreadSelection, { history: "replace" });
      }
      if (!queuedThreadKeys.length && !hadSelection) return result;
      if (
        queuedOpenThread &&
        !autoAdvanceReader &&
        getOpenThreadKey() === removedOpenThreadKey
      ) {
        setOpenThread(null, { history: "replace" });
      }
      // The list drops removed rows itself. Reader actions leave other checks intact.
      if (target?.source === "reader") return result;
      selection.clear();
      if (hadSelection && queuedThreadKeys.length < ids.length) {
        const queued = new Set(queuedThreadKeys);
        for (const id of ids) {
          if (queued.has(id)) continue;
          const index = orderedIds.indexOf(id);
          if (index >= 0) selection.toggle(index);
        }
      }
      return result;
    },
  );

  const openAt = useStableCallback((index: number) => {
    const thread = threads[index];
    if (!thread) return;
    const bundleRow = rowBundles?.get(getListThreadKey(thread));
    if (bundleRow?.kind === "collapsed") {
      // The selection held the bundle; once expanded it would mean one member.
      selection.clear();
      setOpenThread(null);
      userFocusMoves.current += 1;
      setFocusedIndex(index);
      toggleBundle(bundleRow.bundle.id);
      return;
    }
    userFocusMoves.current += 1;
    setFocusedIndex(index);
    setReplyToMessageId(undefined);
    setForwardToMessageId(undefined);
    selection.clear();
    setOpenThread(getListThreadSelection(thread, emailAccountId));
  });

  const collapseBundle = useStableCallback((bundleId: string) => {
    const members = [...(rowBundles?.values() ?? [])].find(
      (row) => row.bundle.id === bundleId,
    )?.bundle.threads;
    const leadIndex = members?.[0]
      ? orderedIds.indexOf(getListThreadKey(members[0]))
      : -1;
    // The members are about to be hidden, so the reader can't stay on one.
    if (
      openThreadKey &&
      members?.some((thread) => getListThreadKey(thread) === openThreadKey)
    )
      setOpenThread(null);
    selection.clear();
    if (leadIndex >= 0) {
      userFocusMoves.current += 1;
      setFocusedIndex(leadIndex);
    }
    toggleBundle(bundleId);
  });

  const move = useCallback(
    (delta: number) => {
      const next = clampIndex(clampedIndex + delta);
      userFocusMoves.current += 1;
      setFocusedIndex(next);
      // Once a reader is open, navigation keeps its content and position in
      // step. A closed list view still lets J/K move the row cursor alone —
      // there the cursor still signals intent, so warm the row for Enter.
      const nextThread = threads[next];
      if ((layout === "split" || openThreadId) && nextThread) {
        setReplyToMessageId(undefined);
        setForwardToMessageId(undefined);
        // A bundle row is not one email, so the reader shows nothing for it.
        const isBundleRow =
          rowBundles?.get(getListThreadKey(nextThread))?.kind === "collapsed";
        setOpenThread(
          isBundleRow
            ? null
            : getListThreadSelection(nextThread, emailAccountId),
        );
      }
    },
    [
      rowBundles,
      clampIndex,
      clampedIndex,
      threads,
      layout,
      openThreadId,
      setOpenThread,
      emailAccountId,
    ],
  );

  const extendSelection = useCallback(
    (delta: number) => {
      const next = clampIndex(clampedIndex + delta);
      selection.extendTo(next, clampedIndex);
      userFocusMoves.current += 1;
      setFocusedIndex(next);
    },
    [clampIndex, clampedIndex, selection],
  );

  useEffect(() => {
    if (!openReaderThreadKey) {
      readAttemptedForOpenThread.current = null;
      return;
    }
    if (
      !openThreadKey ||
      !readerSelectionSettled ||
      !openMessages.length ||
      readAttemptedForOpenThread.current === openThreadKey
    ) {
      return;
    }
    if (!isOpenThreadUnread) {
      // A cached read snapshot can arrive before a fresh unread response.
      return;
    }

    // Remember the durable attempt so this reader doesn't queue duplicates
    // while the outbox is waiting for connectivity or provider recovery.
    readAttemptedForOpenThread.current = openThreadKey;
    markRead([openThreadKey]);
  }, [
    isOpenThreadUnread,
    markRead,
    openMessages.length,
    openReaderThreadKey,
    openThreadKey,
    readerSelectionSettled,
  ]);
  const archiveTargets = useCallback(
    () => runOn((ids) => optimisticArchive(ids, archive), true, true),
    [archive, optimisticArchive, runOn],
  );
  // Archiving again would be a no-op, so archived targets offer the way back.
  const moveToInboxTargets = useCallback(
    () => runOn(moveToInbox, true, true),
    [moveToInbox, runOn],
  );
  const targetsArchived =
    actionTargets.length > 0 &&
    actionTargets.every((target) => isThreadArchived(target.messages));
  const trashTargets = useCallback(
    () => runOn(trash, true, true),
    [runOn, trash],
  );
  const markSpamTargets = useCallback(
    () => runOn(markSpam, true, true),
    [markSpam, runOn],
  );
  const markReadTargets = useCallback(
    () => runOn(markRead, false),
    [markRead, runOn],
  );
  const markUnreadTargets = useStableCallback(() =>
    runOn((ids) => {
      if (openThreadKey && ids.includes(openThreadKey)) {
        readAttemptedForOpenThread.current = openThreadKey;
      }
      return setReadState(ids, false);
    }, true),
  );
  const allStarred =
    actionTargets.length > 0 &&
    actionTargets.every((target) => isThreadStarred(target.messages));
  const starTargets = useCallback(
    () => runOn((ids) => setStarredState(ids, !allStarred), false),
    [runOn, setStarredState, allStarred],
  );
  const snoozeTargets = useCallback(
    (until: Date) =>
      runOn((ids) => snooze(ids, until), true, true, {
        source: "selection",
        keys: actionTargets.map((target) => target.key),
      }),
    [runOn, snooze, actionTargets],
  );
  const readerMessages = openThread?.messages.length
    ? openThread.messages
    : openMessages;
  const readerStarred = isThreadStarred(readerMessages);
  const readerArchived = isThreadArchived(readerMessages);
  const readerActions = useMemo(() => {
    const run = (
      action: (ids: string[]) => Promise<string[]>,
      advance = true,
    ) => {
      if (!openThreadKey) return;
      return runOn(action, true, advance, {
        source: "reader",
        key: openThreadKey,
      });
    };
    const provider = readerEmailAccount?.account.provider;
    const supportsLabels =
      isGoogleProvider(provider) || isMicrosoftProvider(provider);
    const openPicker = (mode: "label" | "move") => {
      if (!openThreadKey || !openThreadSelection) return;
      setLabelPicker({
        mode,
        source: "reader",
        threadKeys: [openThreadKey],
        targets: [openThreadSelection],
      });
    };
    return {
      archive: () => run((ids) => optimisticArchive(ids, archive)),
      moveToInbox: readerArchived ? () => run(moveToInbox) : undefined,
      trash: () => run(trash),
      markSpam: () => run(markSpam),
      toggleStar: () => {
        if (openThreadKey)
          return setStarredState([openThreadKey], !readerStarred);
      },
      markUnread: () =>
        run((ids) => {
          readAttemptedForOpenThread.current = ids[0];
          return setReadState(ids, false);
        }, false),
      label: supportsLabels ? () => openPicker("label") : undefined,
      move: supportsLabels ? () => openPicker("move") : undefined,
      snooze: (until: Date) => run((ids) => snooze(ids, until)),
      openSnooze: () => {
        if (openThreadSelection)
          setPalettePage({
            page: "snooze",
            source: "readerSnooze",
            targets: [openThreadSelection],
          });
      },
    };
  }, [
    openThreadKey,
    openThreadSelection,
    readerEmailAccount?.account.provider,
    readerArchived,
    readerStarred,
    runOn,
    optimisticArchive,
    archive,
    moveToInbox,
    trash,
    markSpam,
    setStarredState,
    setReadState,
    setPalettePage,
    snooze,
  ]);
  const removeLabelsFromTargets = useStableCallback(
    (labelIds: string[], removesFromView: boolean) =>
      runOn(
        (ids) => removeLabels(ids, labelIds, { removesFromView }),
        removesFromView,
        removesFromView,
      ),
  );
  const currentThreadTargets = useMemo(
    () => actionTargets.map((target) => target.selection),
    [actionTargets],
  );
  const openSelectionSnooze = useStableCallback(() => {
    if (!selection.hasSelection || !actionTargets.length) return;
    setPalettePage({
      page: "snooze",
      source: "snooze",
      targets: currentThreadTargets,
    });
  });
  const labelAccountId = currentThreadTargets[0]?.emailAccountId;
  const labelAccount =
    labelAccountId === emailAccountId
      ? emailAccount
      : accountsData?.emailAccounts.find(
          (account) => account.id === labelAccountId,
        );
  // Outlook categories use the same engine membership command as Gmail labels.
  const canLabel =
    currentThreadTargets.length > 0 &&
    (isGoogleProvider(labelAccount?.account.provider) ||
      isMicrosoftProvider(labelAccount?.account.provider)) &&
    currentThreadTargets.every(
      (target) => target.emailAccountId === labelAccountId,
    );
  const openLabelPicker = useStableCallback(() => {
    if (canLabel)
      setLabelPicker({
        source: "context",
        mode: "label",
        threadKeys: actionTargets.map((target) => target.key),
        targets: currentThreadTargets,
      });
  });
  const openMovePicker = useStableCallback(() => {
    if (canLabel)
      setLabelPicker({
        source: "context",
        mode: "move",
        threadKeys: actionTargets.map((target) => target.key),
        targets: currentThreadTargets,
      });
  });
  const senderSplits = useMemo(
    () => (settings?.splits ?? []).filter((split) => split.filters.length > 0),
    [settings?.splits],
  );
  const canAddToSplit =
    !isAllAccounts &&
    actionTargets.length > 0 &&
    senderSplits.some(canAddSendersToSplit);
  const openSplitPicker = useStableCallback(() => {
    if (canAddToSplit)
      setSplitPickerThreads(actionTargets.map((target) => target.messages));
  });
  const singleActionTarget =
    actionTargets.length === 1 ? actionTargets.at(0) : undefined;
  const requestForwardTarget = useStableCallback(() => {
    if (!singleActionTarget) return;
    if (singleActionTarget.key === openThreadKey) {
      requestReaderForward();
      return;
    }

    const targetIndex = threads.findIndex(
      (thread) => getListThreadKey(thread) === singleActionTarget.key,
    );
    const targetThreadKey = getThreadSelectionKey(singleActionTarget.selection);
    if (!targetThreadKey) return;
    pendingComposeRequest.current = {
      mode: "forward",
      threadKey: targetThreadKey,
    };
    if (targetIndex >= 0) {
      userFocusMoves.current += 1;
      setFocusedIndex(targetIndex);
    }
    setReplyToMessageId(undefined);
    setForwardToMessageId(undefined);
    setOpenThread(singleActionTarget.selection);
  });
  // Going to a label has no target conversations, so it uses this account.
  const pickerAccountId =
    labelPicker?.targets[0]?.emailAccountId ?? emailAccountId;
  const pickerAccount =
    pickerAccountId === emailAccountId
      ? emailAccount
      : accountsData?.emailAccounts.find(
          (account) => account.id === pickerAccountId,
        );
  const senderAccount =
    singleActionTarget?.selection.emailAccountId === emailAccountId
      ? emailAccount
      : accountsData?.emailAccounts.find(
          (account) =>
            account.id === singleActionTarget?.selection.emailAccountId,
        );
  const isReaderTarget =
    singleActionTarget !== undefined &&
    singleActionTarget.key === openThreadKey;

  const mailCommandContext = useMemo(
    () => ({
      actions: {
        archive: archiveTargets,
        moveToInbox: targetsArchived ? moveToInboxTargets : undefined,
        forward: singleActionTarget ? requestForwardTarget : undefined,
        label: canLabel ? openLabelPicker : undefined,
        addToSplit: canAddToSplit ? openSplitPicker : undefined,
        star: starTargets,
        markRead: markReadTargets,
        markSpam: markSpamTargets,
        markUnread: markUnreadTargets,
        move: canLabel ? openMovePicker : undefined,
        openExternal:
          isReaderTarget && openExternalUrl
            ? () =>
                window.open(openExternalUrl, "_blank", "noopener,noreferrer")
            : undefined,
        snooze: { targets: currentThreadTargets, run: snoozeTargets },
        readerSnooze: openThreadSelection
          ? { targets: [openThreadSelection], run: readerActions.snooze }
          : undefined,
        translate: isReaderTarget ? translateOpenThread : undefined,
        copyEmail: isReaderTarget ? copyOpenThread : undefined,
        comment: isReaderTarget ? openTeamComments : undefined,
        trash: trashTargets,
      },
      allStarred,
      hasRead: actionTargets.some((target) => !isThreadUnread(target.messages)),
      hasUnread: actionTargets.some((target) =>
        isThreadUnread(target.messages),
      ),
      openExternalLabel:
        isReaderTarget && openExternalUrl
          ? (getOpenInMailboxLabel(readerEmailAccount?.account.provider) ??
            undefined)
          : undefined,
      target: singleActionTarget
        ? {
            emailAccountId: singleActionTarget.selection.emailAccountId,
            threadId: singleActionTarget.selection.threadId,
          }
        : undefined,
      targetCount: actionTargets.length,
    }),
    [
      archiveTargets,
      moveToInboxTargets,
      targetsArchived,
      actionTargets,
      canLabel,
      canAddToSplit,
      openSplitPicker,
      isReaderTarget,
      allStarred,
      starTargets,
      markReadTargets,
      markSpamTargets,
      markUnreadTargets,
      openLabelPicker,
      openMovePicker,
      openExternalUrl,
      readerEmailAccount?.account.provider,
      requestForwardTarget,
      singleActionTarget,
      snoozeTargets,
      currentThreadTargets,
      openThreadSelection,
      readerActions.snooze,
      copyOpenThread,
      translateOpenThread,
      openTeamComments,
      trashTargets,
    ],
  );

  useEffect(() => {
    setMailCommandContext(
      mailCommandContext.targetCount ? mailCommandContext : null,
    );
    return () => setMailCommandContext(null);
  }, [mailCommandContext, setMailCommandContext]);
  const isMailOverlayOpen =
    sidebarState.includes("chat-sidebar") ||
    isHelpOpen ||
    isPaletteOpen ||
    Boolean(labelPicker) ||
    Boolean(splitPickerThreads) ||
    (isMenuOpen && Boolean(openThreadId));

  const selectAccount = useCallback((accountId: string) => {
    const path = getMailAccountUrl(accountId, window.location.search);
    switchDesktopInbox(path, () => redirectToSafeUrl(path), {
      onReuse: () =>
        setLastEmailAccountAction({ emailAccountId: accountId }).catch(
          () => {},
        ),
      // Only an inbox that has to load first is marked, so an instant switch
      // does not re-render this page on the way out. The mark clears when this
      // page is shown again.
      onSettled: (handled) =>
        setPendingAccountId(isPendingSwitch(handled) ? accountId : undefined),
    });
  }, []);

  const resetInboxView = useCallback(
    (view: {
      type: string | null;
      q: string | null;
      split: string | null;
      filter: string | null;
    }) => {
      setSearchDraft(undefined);
      selection.clear();
      userFocusMoves.current += 1;
      setFocusedIndex(0);
      setOpenThread(null);
      setScopeType(view.type);
      setScopeLabelId(null);
      setScopeFolderId(null);
      setSearchParam(view.q);
      setActiveSplitId(view.split);
      setListFilter(view.filter);
    },
    [
      selection.clear,
      setActiveSplitId,
      setListFilter,
      setOpenThread,
      setScopeFolderId,
      setScopeLabelId,
      setScopeType,
      setSearchParam,
    ],
  );

  const resetAllView = useCallback(
    (splitId: string | null) => {
      resetInboxView({ type: null, q: null, split: splitId, filter: null });
      setAccountScope("all");
    },
    [resetInboxView, setAccountScope],
  );

  useEffect(() => {
    const desktop = getInboxZeroDesktopApp();
    if (isAllAccounts) return desktop?.onResetCombinedInbox?.(resetAllView);
    // A tab click that carries a mailbox view or search over from another
    // account reuses this loaded inbox and applies it here.
    return desktop?.onApplyInboxView?.((search) =>
      resetInboxView(parseInboxView(search)),
    );
  }, [isAllAccounts, resetAllView, resetInboxView]);

  const selectAllAccounts = useCallback(() => {
    const keepSplit =
      settings?.splits.some(
        (split) =>
          split.id === activeSplitId &&
          split.filters.every(
            (filter) => filter.kind === MailSplitFilterKind.UNREAD,
          ),
      ) || combinedLabelSplits.some((split) => split.id === activeSplitId);
    const url = new URL(window.location.href);
    for (const key of [
      "thread-id",
      "thread-account-id",
      "type",
      "labelId",
      "folderId",
      "q",
    ]) {
      url.searchParams.delete(key);
    }
    if (!keepSplit) url.searchParams.delete("split");
    url.searchParams.set("accountScope", "all");

    const reset = () => resetAllView(keepSplit ? activeSplitId : null);
    switchDesktopInbox(`${url.pathname}${url.search}${url.hash}`, reset, {
      onCurrent: reset,
      onSettled: (handled) =>
        setPendingAccountId(isPendingSwitch(handled) ? null : undefined),
    });
  }, [activeSplitId, settings?.splits, combinedLabelSplits, resetAllView]);

  // The field can be rendered but inert while the list is held during an open,
  // so the request stays pending until focus actually lands.
  const focusPendingSearch = useCallback(() => {
    const input = searchInputRef.current;
    if (!input) return;
    input.focus();
    if (document.activeElement !== input) return;
    pendingSearchFocusRef.current = false;
    input.select();
  }, []);

  const closeReader = useCallback(() => {
    setOpenThread(null);
  }, [setOpenThread]);

  const goToInbox = useCallback(() => {
    selection.clear();
    setOpenThread(null);
    setScopeType("inbox");
    setScopeLabelId(null);
    setScopeFolderId(null);
  }, [
    selection.clear,
    setOpenThread,
    setScopeFolderId,
    setScopeLabelId,
    setScopeType,
  ]);

  const goToMailbox = useCallback(
    (type: string) => {
      setSearchDraft(undefined);
      setSearchParam(null);
      setListFilter(null);
      selection.clear();
      setOpenThread(null);
      setScopeType(type);
      setScopeLabelId(null);
      setScopeFolderId(null);
    },
    [
      selection.clear,
      setListFilter,
      setOpenThread,
      setScopeFolderId,
      setScopeLabelId,
      setScopeType,
      setSearchParam,
    ],
  );
  const goToLabelView = useStableCallback((labelId: string) => {
    goToMailbox("inbox");
    setScopeType(null);
    setScopeLabelId(labelId);
  });
  const goToSplit = useStableCallback((splitId: string) => {
    goToMailbox("inbox");
    setScopeType(null);
    setActiveSplitId(splitId);
  });
  const { onOpen: openComposeWindow } = useComposeModal();

  const senderCommands =
    senderCommandContext?.emailAccountId ===
      singleActionTarget?.selection.emailAccountId &&
    senderCommandContext?.threadId === singleActionTarget?.selection.threadId
      ? senderCommandContext
      : null;
  const onToggleAssistant = useStableCallback(() =>
    toggleSidebar(["chat-sidebar"]),
  );
  // `useShortcuts` keeps handlers in a ref, so these need no memoization.
  // Opening from the list keeps the list on screen while the reader prepares
  // the email out of sight, so the finished email replaces it in one frame.
  // Once a thread is showing, the reader buffers moves between threads itself.
  const readerPreparing =
    layout === "list" &&
    Boolean(openReaderThreadKey && readerEmailAccount) &&
    visibleReaderThreadKey === undefined;
  if (layout === "list" && !openReaderThreadKey && visibleReaderThreadKey) {
    setVisibleReaderThreadKey(undefined);
  }
  const showList =
    layout === "split" || !openThreadSelection || readerPreparing;
  const closeSetup = () => {
    setSetupParam(null);
    if (!editAllOnly && settings?.setup !== MailSetupState.DONE)
      updatePreferences({ setup: MailSetupState.DONE });
  };
  const openAllSettings = useCallback(() => {
    if (!allSplitId) return;
    setSearchParam(null);
    setActiveSplitId(allSplitId);
    setSetupParam("all");
  }, [allSplitId, setSearchParam, setActiveSplitId, setSetupParam]);
  const onOpenAllSettings =
    canEditAll && !isSetupOpen ? openAllSettings : undefined;
  const canCycleSplits = showSplitTabs && showList;
  const cycleSplit = (step: 1 | -1) => {
    const index = splits.findIndex(
      (split) => split.id === displayedActiveSplitId,
    );
    const target = splits[(index + step + splits.length) % splits.length];
    if (target) setActiveSplitId(target.id);
  };
  const handlers: ShortcutHandlers = (() => {
    if (
      sidePanelThreadId ||
      previewThreadId ||
      labelPicker ||
      splitPickerThreads
    )
      return {};
    let archiveShortcut: ShortcutHandlers["archive"];
    if (!targetsArchived) {
      archiveShortcut = archiveTargets;
    } else if (
      !isMailOverlayOpen &&
      isReaderTarget &&
      !selection.hasSelection &&
      orderedIds.length === 1 &&
      orderedIds[0] === openThreadKey
    ) {
      archiveShortcut = closeReader;
    }
    const canGo = !isAllAccounts && !isMailOverlayOpen;
    const go = (type: string) => (canGo ? () => goToMailbox(type) : undefined);
    // O and N mean the same on a focused message row as anywhere in the
    // reader; only Enter and Space belong to the row itself.
    const readerCommand =
      (command: Parameters<typeof dispatchReaderCommand>[0]) => () =>
        dispatchReaderCommand(command);
    const scrollReader = (direction: 1 | -1) => (event?: KeyboardEvent) => {
      if (isOnThreadMessage(event)) return;
      const reader = document.querySelector<HTMLElement>("[data-mail-reader]");
      reader?.scrollBy({
        top: direction * reader.clientHeight * 0.85,
        behavior: "smooth",
      });
    };
    const viewedLabelId =
      scopeLabelId && userLabels[scopeLabelId] ? scopeLabelId : null;
    const removeViewedLabel =
      viewedLabelId && canLabel && !isMailOverlayOpen
        ? (step: 0 | 1 | -1) => async () => {
            // Chosen before the rows leave: a relative move on the old list
            // afterwards could land on a conversation that was just removed.
            const removedThreadIds = actionTargets.map((target) => target.key);
            const previous =
              step === -1
                ? getPreviousThreadAfterRemoval({
                    threadIds: orderedIds,
                    currentThreadId: openThreadKey,
                    // -1 when the open reader has left the list.
                    currentThreadIndex:
                      clampedIndex >= 0 ? clampedIndex : focusedIndex,
                    removedThreadIds,
                  })
                : null;
            const readerWasOpen = Boolean(openThreadId);
            // A reader the action leaves alone is not one a failure reopened.
            const removedOpenKey = getRemovedOpenThreadKey({
              openThreadKey,
              removedThreadIds,
            });
            const removal = await removeLabelsFromTargets(
              [viewedLabelId],
              true,
            );
            if (
              !previous ||
              !removal ||
              !shouldMoveToPreviousAfterRemoval({
                ...removal,
                removedOpenThreadKey: removedOpenKey,
              })
            )
              return;
            const previousRow = threads.find(
              (thread) => getListThreadKey(thread) === previous.id,
            );
            if (!previousRow) return;
            setFocusedIndex(previous.index);
            if (readerWasOpen || layout === "split")
              setOpenThread(
                getListThreadSelection(previousRow, emailAccountId),
                {
                  history: "replace",
                },
              );
          }
        : undefined;
    const targetUserLabelIds = isAllAccounts
      ? []
      : [
          ...new Set(
            actionTargets.flatMap((target) =>
              target.messages.flatMap((message) => message.labelIds ?? []),
            ),
          ),
        ].filter((labelId) => Boolean(userLabels[labelId]));
    const toggleListFilter = (filter: ListFilter) =>
      canFilterList && !isMailOverlayOpen
        ? () => setListFilter(listFilter === filter ? null : filter)
        : undefined;
    const startReply = (replyAll: boolean) => {
      if (openThreadId || !focusedThread) {
        requestReaderReply(replyAll);
        return;
      }
      // From the closed list the conversation has to load first, so the
      // request waits for its messages rather than replying to nothing.
      const selection = getListThreadSelection(focusedThread, emailAccountId);
      const threadKey = getThreadSelectionKey(selection);
      setForwardToMessageId(undefined);
      setReplyToMessageId(undefined);
      if (threadKey)
        pendingComposeRequest.current = { mode: "reply", threadKey, replyAll };
      setOpenThread(selection);
    };
    return {
      goToInbox: go("inbox"),
      goToStarred: go("starred"),
      goToDrafts: go("draft"),
      goToSent: go("sent"),
      goToDone: go("archive"),
      goToReminders: go(MAIL_REMINDERS_TYPE),
      goToScheduled: go(MAIL_SCHEDULED_TYPE),
      goToAllMail: go("all"),
      goToSpam: go("spam"),
      goToTrash: go("trash"),
      goToOther:
        canGo && splits.some((split) => split.id === OTHER_SPLIT_ID)
          ? () => goToSplit(OTHER_SPLIT_ID)
          : undefined,
      goToLabel: canGo
        ? () =>
            setLabelPicker({
              mode: "go",
              source: "context",
              threadKeys: [],
              targets: [],
            })
        : undefined,
      goToSnippets: isMailOverlayOpen
        ? undefined
        : () =>
            router.push(prefixPath(emailAccountId, "/automation?tab=settings")),
      backToApp: isMailOverlayOpen
        ? undefined
        : () => router.push(prefixPath(emailAccountId, "/automation")),
      copyPageLink: isMailOverlayOpen
        ? undefined
        : () => {
            navigator.clipboard
              .writeText(window.location.href)
              .then(() => toastSuccess({ description: t`Link copied` }))
              .catch(() => toastError({ description: t`Couldn't copy link` }));
          },
      jumpToTop: () => move(-threads.length),
      jumpToBottom: () => move(threads.length),
      scrollDown: openThreadId ? scrollReader(1) : undefined,
      scrollUp: openThreadId ? scrollReader(-1) : undefined,
      expandMessage: openThreadId ? readerCommand("expandMessage") : undefined,
      expandAllMessages: openThreadId
        ? readerCommand("expandAllMessages")
        : undefined,
      nextMessage: openThreadId ? readerCommand("nextMessage") : undefined,
      previousMessage: openThreadId
        ? readerCommand("previousMessage")
        : undefined,
      markNotDone: actionTargets.some((target) =>
        isThreadArchived(target.messages),
      )
        ? moveToInboxTargets
        : undefined,
      toggleRead: actionTargets.some((target) =>
        isThreadUnread(target.messages),
      )
        ? markReadTargets
        : markUnreadTargets,
      removeLabel: removeViewedLabel?.(0),
      removeLabelNext: removeViewedLabel?.(1),
      removeLabelPrevious: removeViewedLabel?.(-1),
      removeAllLabels:
        canLabel && targetUserLabelIds.length && !isMailOverlayOpen
          ? () =>
              removeLabelsFromTargets(
                targetUserLabelIds,
                Boolean(viewedLabelId),
              )
          : undefined,
      filterUnread: toggleListFilter("unread"),
      filterStarred: isOutlook ? undefined : toggleListFilter("starred"),
      filterImportant: isGoogle ? toggleListFilter("important") : undefined,
      composePopOut: isMailOverlayOpen ? undefined : () => openComposeWindow(),
      switchToDraft: openThreadId
        ? (event) => {
            const reader = document.querySelector("[data-mail-reader]");
            const inDraft =
              event?.target instanceof Element &&
              Boolean(event.target.closest("[data-email-editor-root]"));
            if (inDraft) {
              reader
                ?.querySelector<HTMLElement>("[data-thread-message-id]")
                ?.focus();
              return;
            }
            reader
              ?.querySelector<HTMLElement>("[data-email-editor-content]")
              ?.focus();
          }
        : undefined,
      unsubscribe:
        !isMailOverlayOpen && !senderCommands?.isUnsubscribeDisabled
          ? senderCommands?.unsubscribe
          : undefined,
      toggleAutoArchive:
        !isMailOverlayOpen && !senderCommands?.isAutoArchiveDisabled
          ? senderCommands?.toggleAutoArchive
          : undefined,
      next: (event) => {
        if (openThreadId && event?.key === "ArrowDown") return;
        move(1);
      },
      previous: (event) => {
        if (openThreadId && event?.key === "ArrowUp") return;
        move(-1);
      },
      open: openThreadId
        ? (event) => {
            if (
              event?.target instanceof Element &&
              event.target.closest("[data-thread-message-id]")
            )
              return;
            requestReaderReply(true);
          }
        : () => openAt(clampedIndex),
      backToList: isMailOverlayOpen
        ? undefined
        : () => {
            if (selection.hasSelection) selection.clear();
            else if (layout === "list" && openThreadId) closeReader();
            else if (searchValue) setSearch("");
            else if (isScoped) goToInbox();
          },
      // Hidden tabs would change the split out of sight.
      nextSplit: canCycleSplits ? () => cycleSplit(1) : undefined,
      previousSplit: canCycleSplits ? () => cycleSplit(-1) : undefined,
      switchAccount: (event) => {
        const accountNumber = Number(event?.key);
        if (
          !Number.isInteger(accountNumber) ||
          accountNumber < 1 ||
          accountNumber > 9
        )
          return;
        const account = accountsData?.emailAccounts.at(accountNumber - 1);
        if (account && (isAllAccounts || account.id !== emailAccountId)) {
          selectAccount(account.id);
        }
      },
      switchAllAccounts: selectAllAccounts,
      select: () => selection.toggle(clampedIndex),
      selectAll: (event) => {
        const reader = openThreadId
          ? findSelectAllReader(event, { readerFillsView: layout === "list" })
          : null;
        if (reader) selectThreadText(reader);
        else selection.selectAll();
      },
      // The cursor travels with the extension; without that, every repeat
      // re-extends from the same row and the range never grows.
      extendSelectionDown: () => extendSelection(1),
      extendSelectionUp: () => extendSelection(-1),
      label: canLabel ? openLabelPicker : undefined,
      move: canLabel ? openMovePicker : undefined,
      archive: archiveShortcut,
      star: starTargets,
      markSpam: markSpamTargets,
      delete: trashTargets,
      reply: () => startReply(false),
      replyAll: () => startReply(true),
      forward: singleActionTarget ? requestForwardTarget : undefined,
      moreActions: openThreadId
        ? () => setIsMenuOpen((open) => !open)
        : undefined,
      openTeamComments,
      openExternal:
        isReaderTarget && openExternalUrl
          ? () => window.open(openExternalUrl, "_blank", "noopener,noreferrer")
          : undefined,
      translate: isMailOverlayOpen ? undefined : translateOpenThread,
      copyEmail: isMailOverlayOpen ? undefined : copyOpenThread,
      undo: async () => {
        await waitForPendingUndoable();
        if (await undoLatestToast()) return;
        await undo();
      },
      toggleLayout,
      togglePreview,
      toggleAssistant: onToggleAssistant,
      help: () => setIsHelpOpen(true),
      search: isMailOverlayOpen
        ? undefined
        : () => {
            if (selection.hasSelection) selection.clear();
            if (layout === "list" && openThreadId) closeReader();
            pendingSearchFocusRef.current = true;
            focusPendingSearch();
          },
    };
  })();

  useLayoutEffect(() => {
    // The search field remounts when selection clears or the list returns, so
    // consume a pending `/` focus after whichever commit actually rendered it.
    if (pendingSearchFocusRef.current) focusPendingSearch();
  });

  useShortcuts(handlers, { isDesktopApp });

  useEffect(() => {
    document.addEventListener("copy", copySelectedThreadText);
    return () => document.removeEventListener("copy", copySelectedThreadText);
  }, []);

  // Senders the reader actually corresponds with, so "Describe it" can turn a
  // person's name into an address instead of guessing a domain.
  const getSplitSenders = useStableCallback(() => {
    const seen = new Set<string>();
    for (const thread of listedThreads) {
      const from = thread.messages.at(-1)?.headers.from;
      const address = from ? extractEmailAddress(from) : null;
      if (address && address !== userEmail) seen.add(address);
      if (seen.size >= 50) break;
    }
    return [...seen];
  });

  const onMailboxItemDeleted = useCallback(
    async (item: MailboxItem, deleted: Promise<boolean>) => {
      const isActive =
        item.kind === "folder"
          ? scopeFolderId === item.id
          : scopeLabelId === item.id;
      const deletedActiveSplit =
        item.kind === "label" &&
        settings?.splits?.some(
          (split) =>
            split.id === activeSplitId &&
            // Deleting the label removes a split defined solely by it.
            split.filters.length > 0 &&
            split.filters.every(
              (filter) =>
                filter.kind === MailSplitFilterKind.LABEL &&
                filter.value === item.id,
            ),
        );
      if (isActive) {
        await Promise.all([
          setOpenThread(null),
          setScopeType("inbox"),
          item.kind === "folder"
            ? setScopeFolderId(null)
            : setScopeLabelId(null),
        ]);
      }
      if (deletedActiveSplit) setActiveSplitId(null);
      // The delete action drops the label from saved splits once the
      // provider has deleted it, so splits reload only after that.
      if (item.kind === "label" && (await deleted)) await mutateSettings();
    },
    [
      mutateSettings,
      activeSplitId,
      scopeFolderId,
      scopeLabelId,
      setActiveSplitId,
      setOpenThread,
      setScopeFolderId,
      setScopeLabelId,
      setScopeType,
      settings?.splits,
    ],
  );

  const onRemoveLabel = useStableCallback(async (labelId: string) => {
    if (!openThreadSelection || !client) return;
    try {
      const { admission } = await submitConversationChange({
        client,
        accountId: openThreadSelection.emailAccountId,
        conversationId: openThreadSelection.threadId,
        change: {
          kind: "set_membership",
          membership: "label",
          id: labelId,
          present: false,
        },
      });
      if (admission.status === "rejected") {
        toast.error(
          admissionRejectionCopy(admission.code) ?? t`Couldn't remove label`,
        );
      }
    } catch {
      toast.error(t`Couldn't remove label`);
    }
  });

  const refetchReader = useStableCallback(() => {
    Promise.allSettled([refetchOpenThread(), refetchThreadList()]);
  });

  const markOpenThreadRead = useStableCallback(() => {
    if (!openThreadKey) return;
    setReadState([openThreadKey], true);
  });
  const onSendSuccess = useStableCallback(
    (_messageId: string, sentThreadId: string, repliedThreadId: string) => {
      // A held send settles after the undo window, by which time the user may
      // have moved on; only follow the reply if they are still on its thread.
      if (
        !openThreadSelection ||
        repliedThreadId !== openThreadSelection.threadId ||
        !sentThreadId.trim() ||
        sentThreadId === openThreadSelection.threadId
      )
        return;
      setReplyToMessageId(undefined);
      setOpenThread(
        {
          emailAccountId: openThreadSelection.emailAccountId,
          threadId: sentThreadId,
        },
        { history: "replace" },
      );
    },
  );
  const searchFolders = useMemo(
    () =>
      isOutlook && !isAllAccounts
        ? getMailSearchFolders(folders)
        : NO_SEARCH_OPTIONS,
    [folders, isAllAccounts, isOutlook],
  );
  // With the sidebar collapsed to its rail, this is the only sign that the
  // list isn't the inbox.
  const scopeTitle =
    isScoped && !searchQuery
      ? getScopeTitle({
          scopeType,
          scopeLabelId,
          scopeFolderId,
          labels: allLabels,
          folders,
          isGoogle,
          isOutlook,
          i18n,
        })
      : null;
  const chatMailView = useMemo(
    () =>
      buildChatMailView({
        emailAccountId,
        isAllAccounts,
        searchQuery,
        scope: isScoped
          ? {
              labelId: scopeLabelId,
              folderId: scopeFolderId,
              type: scopeType,
              title: scopeTitle,
            }
          : null,
        activeSplit,
        userLabels,
        selectedTargets: selection.hasSelection ? actionTargets : [],
        hiddenDraftMessageIds,
      }),
    [
      emailAccountId,
      isAllAccounts,
      searchQuery,
      isScoped,
      scopeLabelId,
      scopeFolderId,
      scopeType,
      scopeTitle,
      activeSplit,
      userLabels,
      selection.hasSelection,
      actionTargets,
      hiddenDraftMessageIds,
    ],
  );
  useEffect(() => {
    setMailView(chatMailView);
    return () => setMailView(null);
  }, [chatMailView, setMailView]);

  // Threads the assistant asked to select, held until they show up in the list
  // (e.g. after a search it just ran), the wait runs out, or the user changes
  // the selection themselves.
  const [assistantSelection, setAssistantSelection] = useState<string[] | null>(
    null,
  );
  const appliedAssistantKeys = useRef<ReadonlySet<string>>(new Set());
  const applyMailScreenAction = useStableCallback(
    (action: MailScreenAction) => {
      // A search or selection lands in the list, which an open email or
      // preview would otherwise keep covering.
      const revealList = () => {
        setPreview(null);
        if (layout === "list") setOpenThread(null);
      };
      switch (action.action) {
        case "open_thread":
          setOpenThread({ emailAccountId, threadId: action.threadId });
          return;
        case "search":
          revealList();
          setSearch(action.query);
          return;
        case "select_threads":
          revealList();
          // Replaces the selection outright, so an older one can't be left
          // looking like the assistant's pick if no requested row shows up.
          appliedAssistantKeys.current = new Set();
          selection.clear();
          setAssistantSelection(action.threadIds);
          return;
        case "show_split":
          // The chat may have finished after the user switched accounts.
          if (action.emailAccountId !== emailAccountId) return;
          // Split tabs only show on this account's unscoped, unsearched inbox.
          revealList();
          setAssistantSelection(null);
          appliedAssistantKeys.current = new Set();
          selection.clear();
          setSearch("");
          setScopeType(null);
          setScopeLabelId(null);
          setScopeFolderId(null);
          setAccountScope(null);
          setActiveSplitId(action.splitId);
          return;
      }
    },
  );
  useEffect(() => {
    setMailScreenMounted(true);
    return () => {
      setMailScreenMounted(false);
      setPreview(null);
    };
  }, [setMailScreenMounted, setPreview]);
  const closePreview = useCallback(() => setPreview(null), [setPreview]);
  const navigatePreview = useCallback(
    (threadId: string) => setPreview({ emailAccountId, threadId }),
    [emailAccountId, setPreview],
  );
  const openPreviewInReader = useCallback(() => {
    if (!previewThreadId) return;
    setOpenThread({ emailAccountId, threadId: previewThreadId });
    setPreview(null);
  }, [emailAccountId, previewThreadId, setOpenThread, setPreview]);
  useEffect(() => {
    setMailScreenActionHandler(applyMailScreenAction);
    return () => setMailScreenActionHandler(null);
  }, [applyMailScreenAction, setMailScreenActionHandler]);
  useEffect(() => {
    if (!assistantSelection) return;
    const timeout = setTimeout(
      () => setAssistantSelection(null),
      ASSISTANT_SELECTION_WAIT_MS,
    );
    return () => clearTimeout(timeout);
  }, [assistantSelection]);
  const { replace: replaceSelection, selectedIds } = selection;
  useEffect(() => {
    if (!assistantSelection) return;
    const applied = appliedAssistantKeys.current;
    const visibleKeys = new Set(orderedIds);
    // Rows that leave the list (e.g. into a collapsed bundle) drop out of the
    // selection on their own, so only the visible part shows a user's edit.
    if (
      !hasSameKeys(
        onlyKeys(applied, visibleKeys),
        onlyKeys(selectedIds, visibleKeys),
      )
    ) {
      setAssistantSelection(null);
      return;
    }
    const wanted = new Set(assistantSelection);
    // A collapsed bundle row acts on every thread it holds, so open the ones
    // holding a requested thread and select just that thread inside.
    const bundlesToOpen = [...(rowBundles?.values() ?? [])]
      .filter(
        (row) =>
          row.kind === "collapsed" &&
          row.bundle.threads.some((thread) => wanted.has(thread.id)),
      )
      .map((row) => row.bundle.id);
    if (bundlesToOpen.length) {
      setExpandedBundleIds(
        (current) => new Set([...current, ...bundlesToOpen]),
      );
      return;
    }
    const keys = listedThreads
      .filter(
        (thread) =>
          wanted.has(thread.id) &&
          getListThreadSelection(thread, emailAccountId).emailAccountId ===
            emailAccountId,
      )
      .map(getListThreadKey)
      .filter((key) => visibleKeys.has(key));
    const keySet = new Set(keys);
    if (keys.length && !hasSameKeys(keySet, applied)) {
      appliedAssistantKeys.current = keySet;
      replaceSelection(keys);
    }
    if (keys.length === wanted.size) setAssistantSelection(null);
  }, [
    assistantSelection,
    emailAccountId,
    listedThreads,
    orderedIds,
    replaceSelection,
    rowBundles,
    selectedIds,
  ]);
  const collapsedRowKeys = useMemo(
    () =>
      new Set(
        [...(rowBundles ?? [])]
          .filter(([, row]) => row.kind === "collapsed")
          .map(([key]) => key),
      ),
    [rowBundles],
  );
  const previousCollapsedRowKeys = useRef(collapsedRowKeys);
  useEffect(() => {
    const previous = previousCollapsedRowKeys.current;
    previousCollapsedRowKeys.current = collapsedRowKeys;
    // A selected email that new mail turns into the head of a bundle row
    // would otherwise stand for the whole bundle and widen what an action hits.
    const widened = [...selectedIds].filter(
      (key) => collapsedRowKeys.has(key) && !previous.has(key),
    );
    if (!widened.length) return;
    // Filtered to visible rows too, since the selection hook is dropping the
    // members this same change hid.
    const visibleKeys = new Set(orderedIds);
    replaceSelection(
      [...selectedIds].filter(
        (key) => visibleKeys.has(key) && !widened.includes(key),
      ),
    );
  }, [collapsedRowKeys, orderedIds, replaceSelection, selectedIds]);
  const threadCount = threads.length;
  const { selectedCount, selectAll, clear: clearSelection } = selection;
  // Only offered once something is selected, so the tabs sit flush otherwise.
  const selectAllCheckbox = useMemo(
    () =>
      selectedCount > 0 ? (
        <SelectAllCheckbox
          threadCount={threadCount}
          selectedCount={selectedCount}
          onSelectAll={selectAll}
          onClearSelection={clearSelection}
        />
      ) : null,
    [threadCount, selectedCount, selectAll, clearSelection],
  );

  const showReader = layout === "split" || Boolean(openThreadSelection);
  const readerUserLabels = isAllAccounts
    ? (labelsByAccount[openThreadSelection?.emailAccountId ?? ""] ?? NO_LABELS)
    : userLabels;

  const senderCommandsPanel =
    !isReaderTarget &&
    singleActionTarget &&
    senderAccount &&
    !sidePanelThreadId ? (
      <EmailAccountScopeProvider emailAccount={senderAccount}>
        <ListSenderCommands
          key={singleActionTarget.key}
          message={singleActionTarget.messages.at(-1) ?? null}
        />
      </EmailAccountScopeProvider>
    ) : null;

  const labelPickerDialog =
    labelPicker && pickerAccount ? (
      <EmailAccountScopeProvider emailAccount={pickerAccount}>
        <LabelPickerDialog
          threadKeys={labelPicker.threadKeys}
          mode={labelPicker.mode}
          onClose={() => setLabelPicker(null)}
          onApply={async (threadKeys, target) => {
            if (labelPicker.mode === "go") {
              goToLabelView(target.id);
              return [];
            }
            const isMove = labelPicker.mode === "move";
            const applied =
              target.kind === "folder"
                ? await moveToFolder(threadKeys, target.id)
                : await applyLabel(threadKeys, target.id, { archive: isMove });
            if (isMove && applied.length) {
              // Undo reopens the reader only on a thread it was showing and
              // that this move actually took away.
              removedOpenThreadKeyRef.current =
                openThreadKey && applied.includes(openThreadKey)
                  ? openThreadKey
                  : null;
              if (openThreadKey && applied.includes(openThreadKey)) {
                advanceReaderPast(openThreadKey, applied);
              }
              if (labelPicker.source === "context") selection.clear();
            }
            return applied;
          }}
        />
      </EmailAccountScopeProvider>
    ) : null;

  const splitPickerDialog = splitPickerThreads ? (
    <SplitPickerDialog
      splits={senderSplits}
      threads={splitPickerThreads}
      onClose={() => setSplitPickerThreads(null)}
      onApplied={() => {
        setSplitPickerThreads(null);
        selection.clear();
        mutateSettings();
        refetchThreadList();
      }}
    />
  ) : null;

  const accounts = accountsData?.emailAccounts;
  const accountTabs = useMemo(() => {
    if (!isDesktopApp || !accounts || accounts.length < 2) return null;
    return (
      <MailAccountTabs
        accounts={accounts}
        activeAccountId={isAllAccounts ? null : emailAccountId}
        pendingAccountId={pendingAccountId}
        onSelectAccount={selectAccount}
        onSelectAll={selectAllAccounts}
      />
    );
  }, [
    accounts,
    emailAccountId,
    isAllAccounts,
    isDesktopApp,
    pendingAccountId,
    selectAccount,
    selectAllAccounts,
  ]);

  return (
    <MailProductFrame
      header={accountTabs}
      floating={senderCommandsPanel}
      dialogs={
        <>
          {labelPickerDialog}
          {splitPickerDialog}
          {isSetupOpen && (
            <MailSetupPanel
              key={editAllOnly ? "all" : "setup"}
              splits={splitTabs}
              allSplitId={allSplitId}
              editAllOnly={editAllOnly}
              layout={layout}
              bundleInbox={bundleInbox}
              defaultSplitId={settings.defaultSplitId}
              onUpdatePreferences={updatePreferences}
              onToggleBundleInbox={toggleBundleInbox}
              onSelectSplit={setActiveSplitId}
              onClose={closeSetup}
              canHideFromAll={isGoogle}
              supportsStarred={!isOutlook}
            />
          )}
        </>
      }
    >
      <MailShellSidebar
        activeType={
          scopeLabelId || scopeFolderId ? null : (scopeType ?? "inbox")
        }
        activeLabelId={scopeLabelId}
        activeFolderId={scopeFolderId}
        isAllAccounts={isAllAccounts}
        isDesktopApp={isDesktopApp}
        onSelectAccount={selectAccount}
        onSelectAllAccounts={selectAllAccounts}
        onMailboxItemDeleted={onMailboxItemDeleted}
        onNavigate={discardSearchDraft}
        isMobileNavOpen={isMailNavOpen}
        onMobileNavOpenChange={setIsMailNavOpen}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <MailEngineConnectionBanner />
        <div className="relative flex min-h-0 min-w-0 flex-1">
          {showList && (
            <MailListPanel
              layout={layout}
              inert={readerPreparing || Boolean(previewThreadId)}
            >
              <ListToolbar
                onOpenMailNav={() => setIsMailNavOpen(true)}
                layout={layout}
                searchQuery={searchParam ?? ""}
                onSearch={setSearch}
                searchValue={searchValue}
                onSearchChange={onSearchChange}
                searchInputRef={searchInputRef}
                searchLabels={isAllAccounts ? NO_SEARCH_OPTIONS : allLabels}
                searchFolders={searchFolders}
                searchVariant={getMailSearchVariant({
                  isAllAccounts,
                  isOutlook,
                })}
                onToggleLayout={toggleLayout}
                expandedPreview={expandedPreview}
                onTogglePreview={togglePreview}
                bundleInbox={bundleInbox}
                onToggleBundleInbox={
                  viewedSplit ? toggleBundleInbox : undefined
                }
                groupBySender={groupBySender}
                onToggleGroupBySender={
                  viewedSplit ? toggleGroupBySender : undefined
                }
                onToggleAssistant={onToggleAssistant}
                onOpenAllSettings={onOpenAllSettings}
                onOpenSetup={
                  canShowSetup && !isSetupOpen
                    ? () => {
                        // An emptied box can still hold a submitted search,
                        // which would come back and hide the setup preview.
                        setSearchParam(null);
                        setSetupParam("1");
                      }
                    : undefined
                }
                isSetupSuggested={settings?.setup !== MailSetupState.DONE}
                selectAll={showSplitTabs ? null : selectAllCheckbox}
                selectedCount={selection.selectedCount}
                onSnoozeSelected={openSelectionSnooze}
                onArchiveSelected={archiveTargets}
                onMoveToInboxSelected={
                  targetsArchived ? moveToInboxTargets : undefined
                }
                onDeleteSelected={trashTargets}
                isUnreadSelected={actionTargets.some((target) =>
                  isThreadUnread(target.messages),
                )}
                onMarkReadSelected={markReadTargets}
                onMarkUnreadSelected={markUnreadTargets}
                isStarredSelected={allStarred}
                onStarSelected={starTargets}
                onLabelSelected={canLabel ? openLabelPicker : undefined}
                onAddToSplitSelected={
                  canAddToSplit ? openSplitPicker : undefined
                }
                onClearSelection={selection.clear}
              />
              <div data-split-cycle-zone className="contents">
                {showSplitTabs && (
                  <MailSplitTabs
                    leading={selectAllCheckbox}
                    splits={splitTabs}
                    activeSplitId={displayedActiveSplitId}
                    onSelectSplit={setActiveSplitId}
                    allSplitId={allSplitId}
                    onOpenAllSettings={onOpenAllSettings}
                    isAllAccounts={isAllAccounts}
                    getSenders={getSplitSenders}
                    countAccountIds={splitCountAccountIds}
                    portableLabelSplits={
                      isAllAccounts ? combinedLabelSplits : undefined
                    }
                    labelsByAccount={
                      isAllAccounts ? labelsByAccount : undefined
                    }
                    showDivider={isListScrolled}
                  />
                )}
                {scopeTitle ? (
                  <div className="flex items-center gap-1 px-1.5 py-1">
                    <Tooltip
                      shortcuts={[{ id: "backToList", label: t`Go to inbox` }]}
                    >
                      <button
                        type="button"
                        onClick={goToInbox}
                        aria-label={t`Go to inbox`}
                        className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <ChevronLeftIcon className="size-4" />
                      </button>
                    </Tooltip>
                    <h2 className="truncate font-semibold text-base">
                      {scopeTitle}
                    </h2>
                  </div>
                ) : null}
                {listFilter ? (
                  <div className="flex items-center gap-2 px-3 py-1 text-muted-foreground text-xs">
                    <span>
                      <Trans>Filter:</Trans>{" "}
                      <span className="font-medium text-foreground">
                        {i18n._(LIST_FILTER_LABELS[listFilter])}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setListFilter(null)}
                      className="rounded-sm underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Trans>Clear</Trans>
                    </button>
                  </div>
                ) : null}
                {isAllAccounts &&
                combinedThreadState.failedAccountIds.length ? (
                  <div className="border-border border-b bg-amber-50 px-3 py-2 text-amber-900 text-xs dark:bg-amber-950/30 dark:text-amber-200">
                    <Trans>
                      Some inboxes couldn&apos;t be loaded. Try again shortly or
                      check their connections.
                    </Trans>
                  </div>
                ) : null}
                <MailPanelErrorBoundary
                  resetKey={JSON.stringify([
                    emailAccountId,
                    isAllAccounts,
                    query,
                    displayedActiveSplitId,
                    searchQuery,
                  ])}
                  title={t`Unable to show your mail list`}
                >
                  {isScheduledView ? (
                    <ScheduledEmailList />
                  ) : isRemindersView ? (
                    <RemindersList
                      onOpen={(threadId) =>
                        setOpenThread({ emailAccountId, threadId })
                      }
                    />
                  ) : (
                    <>
                      {searchQuery && error && threads.length > 0 ? (
                        <div
                          role="alert"
                          className="px-6 py-3 text-destructive text-sm"
                        >
                          <Trans>
                            Couldn't refresh search results. Showing previously
                            loaded emails.
                          </Trans>
                        </div>
                      ) : null}
                      <LoadingContent
                        loading={
                          !threads.length && (isLoading || !searchSettled)
                        }
                        error={
                          searchQuery && threads.length ? undefined : error
                        }
                        errorComponent={
                          searchQuery && error && !threads.length ? (
                            <div className="flex flex-col items-center pb-8">
                              <ErrorDisplay error={error} />
                              <Button
                                variant="outline"
                                onClick={() =>
                                  refetchThreadList().catch(() =>
                                    toast.error(error.error),
                                  )
                                }
                              >
                                <Trans>Retry search</Trans>
                              </Button>
                            </div>
                          ) : undefined
                        }
                        loadingComponent={
                          <div className="px-6 py-12 text-center text-muted-foreground text-sm">
                            <span
                              className="inline-flex items-center gap-2"
                              role="status"
                            >
                              <LoadingMiniSpinner />
                              {searchQuery ? (
                                <Trans>Searching mail…</Trans>
                              ) : (
                                <Trans>Loading mail…</Trans>
                              )}
                            </span>
                          </div>
                        }
                      >
                        <ThreadList
                          threads={threads}
                          emptyMessage={emptyListMessage}
                          layout={layout}
                          expandedPreview={expandedPreview}
                          userEmail={userEmail}
                          userLabels={isAllAccounts ? NO_LABELS : userLabels}
                          labelsByAccount={labelsByAccount}
                          focusedIndex={clampedIndex}
                          isSelected={selection.isSelected}
                          selectedCount={selection.selectedCount}
                          onOpenThread={openAt}
                          onHoverThread={warmThread}
                          onToggleSelect={selection.toggle}
                          onSelectRangeTo={selection.selectRangeTo}
                          showLoadMore={hasMore}
                          isLoadingMore={isLoadingMore}
                          onLoadMore={loadMore}
                          showSentOpenStatus={
                            scopeType === "sent" && !isAllAccounts
                          }
                          onScrolledChange={setIsListScrolled}
                          rowBundles={rowBundles}
                          onToggleBundle={collapseBundle}
                          listKey={listViewKey}
                        />
                      </LoadingContent>
                    </>
                  )}
                </MailPanelErrorBoundary>
              </div>
            </MailListPanel>
          )}

          {showReader ? (
            <div
              className={cn(
                "flex min-h-0 min-w-0 flex-1 flex-col",
                readerPreparing && "invisible absolute inset-0",
              )}
              // The chat's email preview covers the reader; keep focus out of it.
              inert={Boolean(previewThreadId)}
            >
              <MailReaderPane
                showActionShortcuts={isReaderTarget}
                readerEmailAccount={readerEmailAccount}
                readerKey={openReaderThreadKey}
                planSelection={deferredReaderSelection}
                dataReady={
                  !openThreadSelection ||
                  (readerSelectionSettled &&
                    Boolean(openThreadData || openThreadError))
                }
                onReady={setVisibleReaderThreadKey}
                onClose={closeReader}
                showFixWithChat={
                  !isAllAccounts ||
                  openThreadSelection?.emailAccountId === emailAccountId
                }
                lastMessage={openMessages.at(-1) ?? null}
                lastReceivedMessage={lastReceivedMessage}
                isStarred={readerStarred}
                onToggleStar={readerActions.toggleStar}
                onMarkSpam={readerActions.markSpam}
                onDelete={readerActions.trash}
                onLabel={readerActions.label}
                onMove={readerActions.move}
                onTranslate={translateOpenThread}
                onComment={openTeamComments}
                onPrint={printOpenThread}
                onCopy={copyOpenThread}
                isMenuOpen={isMenuOpen}
                onMenuOpenChange={setIsMenuOpen}
                enableMessageNavigation={!sidePanelThreadId && !previewThreadId}
                thread={openThread ?? null}
                threadId={openThreadId}
                detailSelectionSettled={readerSelectionSettled}
                loading={
                  Boolean(openThreadSelection) &&
                  (!readerSelectionSettled || isOpenThreadLoading)
                }
                error={readerSelectionSettled ? openThreadError : undefined}
                messages={openMessages}
                localAvailability={
                  readerSelectionSettled
                    ? openThreadLocalAvailability
                    : undefined
                }
                userLabels={readerUserLabels}
                layout={layout}
                labelHref={labelHref}
                onRemoveLabel={onRemoveLabel}
                onSnooze={readerActions.openSnooze}
                onArchive={readerActions.archive}
                onMoveToInbox={readerActions.moveToInbox}
                isUnread={isOpenThreadUnread}
                onMarkRead={markOpenThreadRead}
                onMarkUnread={readerActions.markUnread}
                refetch={refetchReader}
                onSendSuccess={onSendSuccess}
                autoOpenReplyForMessageId={replyToMessageId}
                autoOpenReplyAll={replyAllRequested}
                autoOpenReplyRequestId={replyRequestId}
                autoOpenForwardForMessageId={forwardToMessageId}
              />
            </div>
          ) : null}

          {previewThreadId ? (
            <MailPreviewOverlay
              threadId={previewThreadId}
              onClose={closePreview}
              onNavigate={navigatePreview}
              onOpenInReader={openPreviewInReader}
            />
          ) : null}
        </div>
      </div>
    </MailProductFrame>
  );
}

function getScopeTitle({
  scopeType,
  scopeLabelId,
  scopeFolderId,
  labels,
  folders,
  isGoogle,
  isOutlook,
  i18n,
}: {
  scopeType: string | null;
  scopeLabelId: string | null;
  scopeFolderId: string | null;
  labels: { id: string; name: string }[];
  folders: OutlookFolder[];
  isGoogle: boolean;
  isOutlook: boolean;
  i18n: I18n;
}): string | null {
  if (scopeLabelId)
    return labels.find((label) => label.id === scopeLabelId)?.name ?? null;
  if (scopeFolderId)
    return (
      flattenOutlookFolders(folders).find(
        (folder) => folder.id === scopeFolderId,
      )?.displayName ?? null
    );
  const item = [
    ...MAILBOX_ITEMS,
    ...getMailCategories({ isGoogle, isOutlook }),
  ].find((item) => item.type === scopeType);
  return item ? i18n._(item.label) : null;
}

function getMailSearchVariant({
  isAllAccounts,
  isOutlook,
}: {
  isAllAccounts: boolean;
  isOutlook: boolean;
}): "gmail" | "outlook" | "common" {
  if (isAllAccounts) return "common";
  if (isOutlook) return "outlook";
  return "gmail";
}

function useStableOrderedIds(threads: ListThread[]) {
  const previous = useRef<string[]>([]);
  // Selection callbacks close over the ids; keeping them while the order is
  // unchanged means a snapshot that edits one row doesn't re-render every row.
  return useMemo(() => {
    const ids = threads.map(getListThreadKey);
    const unchanged =
      ids.length === previous.current.length &&
      ids.every((id, index) => id === previous.current[index]);
    if (!unchanged) previous.current = ids;
    return previous.current;
  }, [threads]);
}

function switchDesktopInbox(
  path: string,
  fallback: () => void,
  options?: {
    onReuse?: () => void;
    onCurrent?: () => void;
    onSettled?: (handled: boolean | "current" | "reused") => void;
  },
) {
  const switchInbox = getInboxZeroDesktopApp()?.switchInbox;
  if (!switchInbox) {
    fallback();
    return;
  }
  switchInbox(path)
    .catch(() => false as const)
    .then((handled) => {
      options?.onSettled?.(handled);
      if (handled === "current") options?.onCurrent?.();
      if (handled === "reused") options?.onReuse?.();
      if (!handled) fallback();
    });
}

// The tab picked is marked while its inbox loads, as long as the desktop app
// tells this page when the switch settles. Older desktop builds do not.
function isPendingSwitch(handled: boolean | "current" | "reused") {
  return handled === true && Boolean(getInboxZeroDesktopApp()?.onInboxShown);
}

const LIST_FILTERS = ["unread", "starred", "important"] as const;
type ListFilter = (typeof LIST_FILTERS)[number];

/** What an action on the list removed, and whether the user moved on meanwhile. */
type RunOnResult = { queuedThreadKeys: string[]; userMovedOn: boolean };

const LIST_FILTER_LABELS: Record<ListFilter, MessageDescriptor> = {
  unread: msg`Unread`,
  starred: msg`Starred`,
  important: msg`Important`,
};

function parseListFilter(value: string | null): ListFilter | null {
  return LIST_FILTERS.find((filter) => filter === value) ?? null;
}

function withListFilter(
  query: ThreadsQuery,
  filter: ListFilter | null,
): ThreadsQuery {
  if (!filter) return query;
  // A query with no mailbox of its own means the inbox; adding a label to it
  // would otherwise widen it to the whole mailbox.
  const scoped: ThreadsQuery =
    query.type || query.labelId || query.folderId || query.labelIds?.length
      ? query
      : { ...query, type: "inbox" };
  if (filter === "unread") return { ...scoped, isUnread: true };
  const labelId =
    filter === "starred" ? GmailLabel.STARRED : GmailLabel.IMPORTANT;
  return { ...scoped, labelIds: [...(scoped.labelIds ?? []), labelId] };
}

// A message row handles its own Enter and Space (open, collapse).
function isOnThreadMessage(event?: KeyboardEvent) {
  return (
    event?.target instanceof Element &&
    Boolean(event.target.closest("[data-thread-message-id]"))
  );
}

const EMPTY_SEARCH_THREADS: ListThread[] = [];
const NO_SEARCH_OPTIONS: { name: string }[] = [];

function onlyKeys(keys: ReadonlySet<string>, allowed: ReadonlySet<string>) {
  return new Set([...keys].filter((key) => allowed.has(key)));
}

function hasSameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  return a.size === b.size && [...a].every((key) => b.has(key));
}

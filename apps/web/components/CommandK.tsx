"use client";

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { isThreadStarred } from "@/app/(app)/[emailAccountId]/mail/star-state";
import * as React from "react";
import dynamic from "next/dynamic";
import {
  BanIcon,
  HistoryIcon,
  ImageIcon,
  Loader2Icon,
  MessageSquarePlusIcon,
  MonitorIcon,
  MoonIcon,
  SparklesIcon,
  SunIcon,
  UsersIcon,
} from "lucide-react";
import { toast } from "sonner";
import { useTheme } from "next-themes";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { buildMailCommandPalette } from "@/app/(app)/[emailAccountId]/mail/mail-command-palette";
import {
  DEFAULT_SNOOZE_MODE,
  type DatedSnoozeMode,
  isSnoozeModeToggleKey,
  toggleSnoozeMode,
} from "@/app/(app)/[emailAccountId]/mail/snooze-command-palette";
import { mailEngineSupportsSnoozeModes } from "@/utils/mail-engine/desktop-ipc";
import {
  buildBlockCommands,
  buildBlockedSendersPalette,
  buildSpamFollowUpPalette,
  buildUnsubscribeFollowUpPalette,
  getBlockOptions,
  getFollowUpHeading,
  hasBlockOptions,
  type SenderFollowUp,
} from "@/app/(app)/[emailAccountId]/mail/sender-follow-up";
import { useBlockSenders } from "@/app/(app)/[emailAccountId]/mail/use-block-senders";
import { useBlockedSenders } from "@/hooks/useBlockedSenders";
import { addToArchiveSenderThreadQueue } from "@/store/archive-sender-queue";
import { addToDeleteSenderQueue } from "@/store/delete-sender-queue";
import { buildMoveToSplitCommands } from "@/app/(app)/[emailAccountId]/mail/move-to-split-commands";
import { BulkActionsDialog } from "@/components/bulk-actions/BulkActionsDialog";
import { GetMeToZeroDialog } from "@/components/bulk-actions/GetMeToZeroDialog";
import { ShortcutsDialog } from "@/app/(app)/[emailAccountId]/mail/ShortcutsDialog";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import { useComposeModal } from "@/providers/ComposeModalProvider";
import { env } from "@/env";
import {
  bulkActionsOpenAtom,
  commandPalettePageAtom,
  feedbackDialogOpenAtom,
  getActiveSnooze,
  getMeToZeroOpenAtom,
  mailCommandContextAtom,
  mailScreenCommandsAtom,
  notificationsDialogOpenAtom,
  senderBulkActionsAtom,
  senderCommandContextAtom,
  senderFollowUpAtom,
  shortcutsDialogOpenAtom,
} from "@/store/command-palette";
import { buildMailScreenCommandPalette } from "@/app/(app)/[emailAccountId]/mail/mail-screen-command-palette";
import { NotificationsDialog } from "@/components/NotificationsDialog";
import type {
  MailCommandContext,
  SenderCommandContext,
} from "@/store/command-palette";
import { useDisplayedEmail } from "@/hooks/useDisplayedEmail";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useCommandPaletteCommands } from "@/hooks/useCommandPaletteCommands";
import { fuzzySearch } from "@/lib/commands/fuzzy-search";
import type { Command, CommandSection } from "@/lib/commands/types";
import { ShortcutsProvider } from "@/lib/shortcuts/ShortcutsProvider";
import { ShortcutCoach } from "@/components/ShortcutCoach";
import { useShortcuts } from "@/lib/shortcuts/useShortcuts";
import {
  buildShortcutPaletteCommands,
  MAIL_SHORTCUT_SCOPES,
  type ShortcutHandlers,
} from "@/lib/shortcuts/registry";
import { useThread } from "@/hooks/useThread";
import { useOptionalMailClient } from "@inboxzero/mail-react/MailEngineProvider";
import { mutationPayloadToChange } from "@/utils/mail-engine/mutation-change";
import { submitConversationChange } from "@/utils/mail-engine/submit-conversations";
import { admissionRejectionCopy } from "@/utils/mail-engine/admission-notice";
import { AccountCommandList } from "@/components/AccountCommandList";
import { toastError } from "@/components/Toast";
import { trackMailAction } from "@/utils/analytics/mail-usage";
import { useRemoteImagesSetting } from "@/hooks/useRemoteImagesSetting";
import { useUpdateRemoteImagesSetting } from "@/hooks/useUpdateRemoteImagesSetting";
import { buildImageSettingsCommandPalette } from "@/app/(app)/[emailAccountId]/mail/image-settings-command-palette";

// Split chrono-node and its 8 locale parsers out of the app-wide CommandK
// startup bundle; they only load when the user opens the snooze sub-palette.
const SnoozeCommandList = dynamic(
  () =>
    import("@/components/SnoozeCommandList").then(
      (mod) => mod.SnoozeCommandList,
    ),
  {
    loading: () => (
      <div className="flex items-center justify-center py-6">
        <Loader2Icon className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    ),
  },
);

const SECTION_ORDER: CommandSection[] = [
  "actions",
  "navigation",
  "rules",
  "accounts",
  "settings",
];

const SECTION_LABELS: Record<CommandSection, MessageDescriptor> = {
  actions: msg`Actions`,
  navigation: msg`Navigation`,
  rules: msg`Rules`,
  accounts: msg`Switch Account`,
  settings: msg`Settings`,
};

/** Still shown in ⌘K when a conversation is selected and mail actions take over. */
const ALWAYS_VISIBLE_SHORTCUT_COMMANDS = new Set(["compose", "help"]);

// Mounted app-wide. It enables the mail scope everywhere so the side-panel email
// viewer keeps its triage keys on any page. That doesn't collide with the mail
// route's own bindings: these handlers are only defined when the side panel has a
// thread (`side-panel-thread-id`), which the mail list never sets — and the mail
// screen in turn stands down while the side panel is open.
export function CommandK({ feedbackEnabled }: { feedbackEnabled: boolean }) {
  return (
    <ShortcutsProvider scopes={MAIL_SHORTCUT_SCOPES}>
      <CommandPalette feedbackEnabled={feedbackEnabled} />
      <ShortcutsDialog />
      <GetMeToZeroDialog />
      <BulkActionsDialog />
      <AccountNotificationsDialog />
      <ShortcutCoach />
    </ShortcutsProvider>
  );
}

function AccountNotificationsDialog() {
  const [open, setOpen] = useAtom(notificationsDialogOpenAtom);
  const { emailAccountId } = useAccount();
  if (!emailAccountId) return null;
  return <NotificationsDialog open={open} onOpenChange={setOpen} />;
}

function CommandPalette({ feedbackEnabled }: { feedbackEnabled: boolean }) {
  const mailCommandContext = useAtomValue(mailCommandContextAtom);
  const senderCommandContext = useAtomValue(senderCommandContextAtom);
  const displayedEmail = useDisplayedEmail();
  const activeMailContext = displayedEmail.threadId ? null : mailCommandContext;
  const senderContextMatchesTarget = Boolean(
    activeMailContext?.target &&
      senderCommandContext &&
      activeMailContext.target.emailAccountId ===
        senderCommandContext.emailAccountId &&
      activeMailContext.target.threadId === senderCommandContext.threadId,
  );

  return (
    <CommandPaletteContent
      feedbackEnabled={feedbackEnabled}
      displayedEmail={displayedEmail}
      mailCommandContext={activeMailContext}
      senderCommandContext={
        senderContextMatchesTarget ? senderCommandContext : null
      }
    />
  );
}

function CommandPaletteContent({
  feedbackEnabled,
  displayedEmail,
  mailCommandContext,
  senderCommandContext,
}: {
  feedbackEnabled: boolean;
  displayedEmail: ReturnType<typeof useDisplayedEmail>;
  mailCommandContext: MailCommandContext | null;
  senderCommandContext: SenderCommandContext | null;
}) {
  const { i18n, t } = useLingui();
  const [activePage, setPage] = useAtom(commandPalettePageAtom);
  const setShortcutsOpen = useSetAtom(shortcutsDialogOpenAtom);
  const setFeedbackOpen = useSetAtom(feedbackDialogOpenAtom);
  const setGetMeToZeroOpen = useSetAtom(getMeToZeroOpenAtom);
  const setBulkActionsOpen = useSetAtom(bulkActionsOpenAtom);
  const setNotificationsOpen = useSetAtom(notificationsDialogOpenAtom);
  const mailScreenCommands = useAtomValue(mailScreenCommandsAtom);
  const [search, setSearch] = React.useState("");
  // Tab on the Remind me page switches "only if no reply" and "regardless".
  const [snoozeMode, setSnoozeMode] =
    React.useState<DatedSnoozeMode>(DEFAULT_SNOOZE_MODE);
  // An older desktop app's mail engine drops the mode: plain reminders only.
  const snoozeModesSupported = mailEngineSupportsSnoozeModes();
  const [followUp, setFollowUp] = useAtom(senderFollowUpAtom);
  const senderBulkActions = useAtomValue(senderBulkActionsAtom);
  const page =
    activePage?.page === "follow-up" && !followUp
      ? "root"
      : (activePage?.page ?? "root");
  const snooze = mailCommandContext?.actions.snooze;
  const onSnooze =
    activePage?.page === "snooze"
      ? getActiveSnooze(activePage, mailCommandContext?.actions)
      : undefined;
  const invalidSnooze = page === "snooze" && !onSnooze;
  const isSnoozePage = page === "snooze";
  React.useEffect(() => {
    // Each Remind me page starts in Superhuman's default mode.
    if (isSnoozePage) setSnoozeMode(DEFAULT_SNOOZE_MODE);
  }, [isSnoozePage]);
  const open = activePage !== null && !invalidSnooze;
  React.useEffect(() => {
    if (invalidSnooze) {
      setPage(null);
      setSearch("");
    }
  }, [invalidSnooze, setPage]);
  const openSnooze = snooze
    ? () => {
        setSearch("");
        setPage({ page: "snooze", source: "snooze", targets: snooze.targets });
      }
    : undefined;
  const { setTheme } = useTheme();
  const remoteImagesSetting = useRemoteImagesSetting();
  const updateRemoteImagesSetting = useUpdateRemoteImagesSetting();

  const { emailAccountId } = useAccount();
  const { blockSenders, unblockSender } = useBlockSenders();
  const blockCandidates = mailCommandContext?.blockCandidates ?? null;
  const blockAccountId =
    (followUp?.kind === "spam" ? followUp.emailAccountId : undefined) ??
    blockCandidates?.emailAccountId ??
    emailAccountId;
  const { data: blockAccountBlocks } = useBlockedSenders(blockAccountId, {
    enabled: Boolean(followUp || blockCandidates),
  });
  const { data: blockedSendersData, isLoading: isBlockedSendersLoading } =
    useBlockedSenders(emailAccountId, { enabled: page === "blocked" });
  const shownFollowUpId = React.useRef<string | null>(null);

  // Mark Spam and Unsubscribe set a follow-up; it opens here right away.
  React.useEffect(() => {
    if (!followUp || shownFollowUpId.current === followUp.id) return;
    shownFollowUpId.current = followUp.id;
    if (
      followUp.kind === "spam" &&
      !hasBlockOptions(
        getBlockOptions(
          followUp,
          blockAccountBlocks?.blockedSenders,
          blockAccountBlocks?.domainBlocksMatchLongerDomains,
        ),
      )
    ) {
      setFollowUp(null);
      return;
    }
    setSearch("");
    setPage({ page: "follow-up" });
  }, [blockAccountBlocks, followUp, setFollowUp, setPage]);
  const client = useOptionalMailClient();
  const { threadId, showEmail } = displayedEmail;
  const { data: displayedThread, isLoading: isDisplayedThreadLoading } =
    useThread({ id: threadId });
  const { onOpen: onOpenComposeModal } = useComposeModal();
  const { commands, isLoading } = useCommandPaletteCommands({
    enabled: open && !mailCommandContext,
  });

  const shortcutHandlers: ShortcutHandlers = {
    commandPalette: () => {
      setSearch("");
      setPage((current) => (current === null ? { page: "root" } : null));
    },
    compose: env.NEXT_PUBLIC_MAIL_APP_ENABLED ? onOpenComposeModal : undefined,
    help: () => setShortcutsOpen(true),
    archive: threadId
      ? async () => {
          if (displayedThread?.thread.id !== threadId) {
            toastError({
              description: isDisplayedThreadLoading
                ? t`Email is still loading`
                : t`Email is unavailable`,
            });
            return;
          }
          try {
            const change = mutationPayloadToChange({ kind: "archive" });
            if (!client || !change) {
              throw new Error("Mail engine is unavailable");
            }
            const { admission } = await submitConversationChange({
              accountId: emailAccountId,
              change,
              client,
              conversationId: threadId,
            });
            if (admission.status === "rejected") {
              toastError({
                description:
                  admissionRejectionCopy(admission.code) ??
                  t`Couldn't queue archiving this email`,
              });
              return;
            }
            showEmail(null);
          } catch {
            toastError({
              description: t`Couldn't queue archiving this email`,
            });
          }
        }
      : undefined,
    star: threadId
      ? async () => {
          if (displayedThread?.thread.id !== threadId) {
            toastError({
              description: isDisplayedThreadLoading
                ? t`Email is still loading`
                : t`Email is unavailable`,
            });
            return;
          }
          try {
            const change = mutationPayloadToChange({
              kind: "set_starred_state",
              starred: !isThreadStarred(displayedThread.thread.messages),
            });
            if (!client || !change) {
              throw new Error("Mail engine is unavailable");
            }
            const { admission } = await submitConversationChange({
              accountId: emailAccountId,
              change,
              client,
              conversationId: threadId,
            });
            if (admission.status === "rejected") {
              toastError({
                description:
                  admissionRejectionCopy(admission.code) ??
                  t`Couldn’t update the star for this email`,
              });
            }
          } catch {
            toastError({
              description: t`Couldn’t update the star for this email`,
            });
          }
        }
      : undefined,
    forward:
      threadId && displayedThread?.thread.id === threadId
        ? () => {
            const messageId = displayedThread.thread.messages.at(-1)?.id;
            if (!messageId) return;
            showEmail({
              threadId,
              autoOpenForwardForMessageId: messageId,
              showReplyButton: true,
            });
          }
        : undefined,
    snooze: openSnooze,
    // While the palette is open, Escape belongs to the dialog.
    backToList: open || !threadId ? undefined : () => showEmail(null),
  };

  useShortcuts(shortcutHandlers);

  const shortcutCommands = buildShortcutPaletteCommands(shortcutHandlers, i18n);
  const mailCommands = mailCommandContext
    ? buildMailCommandPalette({
        actions: {
          archive: mailCommandContext.actions.archive,
          moveToInbox: mailCommandContext.actions.moveToInbox,
          forward: mailCommandContext.actions.forward,
          label: mailCommandContext.actions.label,
          addToSplit: mailCommandContext.actions.addToSplit,
          star: mailCommandContext.actions.star,
          markRead: mailCommandContext.actions.markRead,
          markSpam: mailCommandContext.actions.markSpam,
          markUnread: mailCommandContext.actions.markUnread,
          move: mailCommandContext.actions.move,
          mute: mailCommandContext.actions.mute,
          unmute: mailCommandContext.actions.unmute,
          openSnooze,
          trash: mailCommandContext.actions.trash,
          openExternal: mailCommandContext.actions.openExternal,
          translate: mailCommandContext.actions.translate,
          createEvent: mailCommandContext.actions.createEvent,
          toggleCalendar: mailCommandContext.actions.toggleCalendar,
          copyEmail: mailCommandContext.actions.copyEmail,
          comment: mailCommandContext.actions.comment,
          print: mailCommandContext.actions.print,
          openLinksAndAttachments:
            mailCommandContext.actions.openLinksAndAttachments,
          toggleAutoSummarize: mailCommandContext.actions.toggleAutoSummarize,
          writeWithAi: mailCommandContext.actions.writeWithAi,
          toggleAutoArchive: senderCommandContext?.toggleAutoArchive,
          // Without an unsubscribe link Cmd+U blocks, which Block sender
          // below already offers.
          unsubscribe: senderCommandContext?.canUnsubscribe
            ? senderCommandContext.unsubscribe
            : undefined,
        },
        allStarred: mailCommandContext.allStarred,
        autoSummarize: mailCommandContext.autoSummarize,
        hasRead: mailCommandContext.hasRead,
        hasUnread: mailCommandContext.hasUnread,
        isAutoArchived: senderCommandContext?.isAutoArchived,
        isAutoArchiveDisabled: senderCommandContext?.isAutoArchiveDisabled,
        isUnsubscribeDisabled: senderCommandContext?.isUnsubscribeDisabled,
        unsubscribeLabel: senderCommandContext?.unsubscribeLabel,
        openExternalLabel: mailCommandContext.openExternalLabel,
        targetCount: mailCommandContext.targetCount,
        i18n,
      })
    : [];

  const moveToSplit = mailCommandContext?.actions.moveToSplit;
  if (mailCommandContext && moveToSplit) {
    mailCommands.push(
      ...buildMoveToSplitCommands({
        moveToSplit,
        sender: mailCommandContext.moveSender,
        targetCount: mailCommandContext.targetCount,
        i18n,
      }),
    );
  }
  // Superhuman's inbox-wide commands, on every screen with a mailbox.
  const bulkCommands: Command[] = emailAccountId
    ? [
        {
          id: "get-me-to-zero",
          label: t`Get Me To Zero`,
          icon: SparklesIcon,
          section: "actions",
          keywords: ["zero", "inbox zero", "archive", "old", "clean", "done"],
          action: () => setGetMeToZeroOpen(true),
        },
        {
          id: "bulk-actions",
          label: t`Bulk Actions`,
          icon: HistoryIcon,
          section: "actions",
          keywords: ["bulk", "undo", "history", "restore", "zero"],
          action: () => setBulkActionsOpen(true),
        },
      ]
    : [];

  if (blockCandidates) {
    mailCommands.push(
      ...buildBlockCommands({
        i18n,
        options: getBlockOptions(
          blockCandidates,
          blockAccountBlocks?.blockedSenders,
          blockAccountBlocks?.domainBlocksMatchLongerDomains,
        ),
        onBlock: (kind, values) => {
          blockSenders({
            emailAccountId: blockCandidates.emailAccountId,
            kind,
            values,
          });
        },
        domainMatchesLongerDomains:
          blockAccountBlocks?.domainBlocksMatchLongerDomains,
      }),
    );
  }

  const screenCommands = buildMailScreenCommandPalette({
    actions: {
      newSplitFromSearch: mailScreenCommands?.newSplitFromSearch,
      notifications: emailAccountId
        ? () => setNotificationsOpen(true)
        : undefined,
    },
    i18n,
  });

  let allCommands: Command[];
  if (page === "follow-up" && followUp) {
    allCommands = buildFollowUpCommands(followUp);
  } else if (page === "blocked") {
    allCommands = buildBlockedSendersPalette({
      i18n,
      blockedSenders: blockedSendersData?.blockedSenders ?? [],
      onUnblock: (block) => {
        unblockSender({ emailAccountId, id: block.id, value: block.value });
      },
    });
  } else if (page === "images") {
    allCommands = buildImageSettingsCommandPalette({
      current: remoteImagesSetting,
      onSelect: updateRemoteImagesSetting,
      i18n,
    });
  } else {
    const actionCommands = mailCommandContext
      ? [
          ...mailCommands,
          ...shortcutCommands.filter((command) =>
            ALWAYS_VISIBLE_SHORTCUT_COMMANDS.has(command.id),
          ),
        ]
      : shortcutCommands;
    const themeCommands: Command[] = [
      { theme: "dark", label: t`Set Theme: Dark`, icon: MoonIcon },
      { theme: "light", label: t`Set Theme: Light`, icon: SunIcon },
      { theme: "system", label: t`Set Theme: System`, icon: MonitorIcon },
    ].map(({ theme, label, icon }) => ({
      id: `theme-${theme}`,
      label,
      icon,
      section: "settings",
      keywords: ["theme", "appearance", "mode", theme],
      action: () => setTheme(theme),
    }));
    allCommands = [
      ...actionCommands,
      ...bulkCommands,
      ...screenCommands,
      {
        id: "image-settings",
        label: t`Image Settings`,
        description: t`Load remote images always, ask, or never`,
        icon: ImageIcon,
        section: "settings",
        keywords: [
          "images",
          "pictures",
          "remote",
          "tracking",
          "pixels",
          "privacy",
        ],
        closeOnSelect: false,
        action: () => {
          setSearch("");
          setPage({ page: "images" });
        },
      },
      {
        id: "switch-accounts",
        label: t`Switch accounts`,
        icon: UsersIcon,
        section: "accounts",
        keywords: ["switch", "accounts", "email", "inbox"],
        closeOnSelect: false,
        action: () => setPage({ page: "accounts" }),
      },
      ...(emailAccountId
        ? [
            {
              id: "blocked-senders",
              label: t`Blocked Senders`,
              icon: BanIcon,
              section: "settings" as const,
              keywords: ["blocked", "block", "unblock", "senders", "spam"],
              closeOnSelect: false,
              action: () => {
                setSearch("");
                setPage({ page: "blocked" });
              },
            },
          ]
        : []),
      ...commands,
      ...themeCommands,
    ];
    if (feedbackEnabled) {
      allCommands.push({
        id: "send-feedback",
        label: t`Send feedback`,
        icon: MessageSquarePlusIcon,
        section: "settings",
        keywords: ["feedback", "bug", "report", "suggestion", "idea"],
        action: () => setFeedbackOpen(true),
      });
    }
  }

  const filteredCommands =
    page === "images" || !search.trim()
      ? allCommands
      : fuzzySearch(search, allCommands);
  const groupedCommands = groupCommands(filteredCommands);

  const executeCommand = (command: Command) => {
    if (command.disabled) return;
    setSearch("");
    if (command.closeOnSelect !== false) {
      setPage(null);
      if (page === "follow-up") setFollowUp(null);
    }
    command.action();
    trackMailAction({ action: command.id, source: "palette" });
  };

  const handleOpenChange = (isOpen: boolean) => {
    setPage(isOpen ? { page: "root" } : null);
    setSearch("");
    if (!isOpen) setFollowUp(null);
  };

  function buildFollowUpCommands(current: SenderFollowUp): Command[] {
    if (current.kind === "spam") {
      return buildSpamFollowUpPalette({
        i18n,
        options: getBlockOptions(
          current,
          blockAccountBlocks?.blockedSenders,
          blockAccountBlocks?.domainBlocksMatchLongerDomains,
        ),
        onBlock: (kind, values) => {
          blockSenders({
            emailAccountId: current.emailAccountId,
            kind,
            values,
          });
        },
        onDismiss: () => {},
        domainMatchesLongerDomains:
          blockAccountBlocks?.domainBlocksMatchLongerDomains,
      });
    }
    const { sender, emailAccountId: senderAccountId } = current;
    return buildUnsubscribeFollowUpPalette({
      i18n,
      followUp: current,
      onMarkDoneAll: () => {
        if (senderBulkActions) {
          senderBulkActions.markDoneAll(sender, senderAccountId);
          return;
        }
        addToArchiveSenderThreadQueue({
          sender,
          emailAccountId: senderAccountId,
        }).catch(() =>
          toast.error(t`Couldn't mark conversations from ${sender} done`),
        );
      },
      onTrashAll: () => {
        if (senderBulkActions) {
          senderBulkActions.trashAll(sender, senderAccountId);
          return;
        }
        addToDeleteSenderQueue({
          sender,
          emailAccountId: senderAccountId,
        }).catch(() =>
          toast.error(t`Couldn't trash conversations from ${sender}`),
        );
      },
      onKeep: () => {},
    });
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={handleOpenChange}
      onEscapeKeyDown={(event) => {
        // Escape on a follow-up keeps things as they are and closes.
        if (page === "root" || page === "follow-up") return;
        event.preventDefault();
        setPage({ page: "root" });
        setSearch("");
      }}
      commandProps={{
        // Disable cmdk's built-in filter since we use custom fuzzy search.
        shouldFilter: false,
        onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
          if (
            page === "snooze" &&
            snoozeModesSupported &&
            isSnoozeModeToggleKey(event)
          ) {
            // Stays inside the palette: never moves focus or cycles splits.
            event.preventDefault();
            setSnoozeMode(toggleSnoozeMode);
          }
          if (event.key !== "Escape") event.stopPropagation();
        },
      }}
    >
      <CommandInput
        key={page}
        autoFocus
        placeholder={
          {
            root: t`Type a command or search...`,
            snooze: t`When should it return? Try Friday at 3pm`,
            accounts: t`Search accounts...`,
            "follow-up": t`Choose with Enter, or press Esc to skip`,
            blocked: t`Search blocked senders...`,
            images: t`Choose when remote images load`,
          }[page]
        }
        value={search}
        onValueChange={setSearch}
      />
      {page === "snooze" && snoozeModesSupported ? (
        <div
          className="flex items-center justify-between gap-3 border-border border-b px-3 py-2 text-muted-foreground text-xs"
          data-testid="snooze-mode"
        >
          <span className="font-medium text-foreground">
            {snoozeMode === "if_no_reply"
              ? t`Only if no reply`
              : t`Regardless of replies`}
          </span>
          <span>
            <Trans>
              Press <kbd className="font-sans">Tab</kbd> to switch
            </Trans>
          </span>
        </div>
      ) : null}
      <CommandList>
        {page === "accounts" ? (
          <AccountCommandList
            search={search}
            onClose={() => handleOpenChange(false)}
            onBack={() => {
              setPage({ page: "root" });
              setSearch("");
            }}
          />
        ) : onSnooze ? (
          <SnoozeCommandList
            search={search}
            mode={snoozeMode}
            supportsModes={snoozeModesSupported}
            onSnooze={onSnooze}
            onExecute={executeCommand}
          />
        ) : isLoading || (page === "blocked" && isBlockedSendersLoading) ? (
          <div className="flex items-center justify-center py-6">
            <Loader2Icon className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : (
          <>
            <CommandEmpty>
              {page === "blocked" && !blockedSendersData?.blockedSenders.length
                ? t`No blocked senders. Block one from a conversation with Command K.`
                : t`No results found.`}
            </CommandEmpty>
            {SECTION_ORDER.map((section, index) => {
              const sectionCommands = groupedCommands[section];
              if (sectionCommands.length === 0) return null;

              const showSeparator =
                index > 0 &&
                SECTION_ORDER.slice(0, index).some(
                  (s) => groupedCommands[s].length > 0,
                );

              return (
                <React.Fragment key={section}>
                  {showSeparator && <CommandSeparator />}
                  <CommandGroup
                    heading={
                      page === "follow-up" && followUp
                        ? getFollowUpHeading(i18n, followUp)
                        : page === "blocked"
                          ? t`Blocked Senders`
                          : page === "images"
                            ? t`Image Settings`
                            : i18n._(SECTION_LABELS[section])
                    }
                  >
                    {sectionCommands.map((command) => (
                      <CommandItem
                        key={command.id}
                        value={`${command.id} ${command.label} ${command.keywords?.join(" ") || ""}`}
                        disabled={command.disabled}
                        onSelect={() => executeCommand(command)}
                      >
                        {command.icon && (
                          <command.icon className="mr-2 h-4 w-4" />
                        )}
                        <span className="flex-1">{command.label}</span>
                        {command.description && (
                          <span className="ml-3 shrink-0 text-xs text-muted-foreground">
                            {command.description}
                          </span>
                        )}
                        {command.shortcut && (
                          <CommandShortcut>{command.shortcut}</CommandShortcut>
                        )}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </React.Fragment>
              );
            })}
          </>
        )}
      </CommandList>
    </CommandDialog>
  );
}

function groupCommands(commands: Command[]) {
  const groups: Record<CommandSection, Command[]> = {
    actions: [],
    navigation: [],
    rules: [],
    accounts: [],
    settings: [],
  };

  for (const command of commands) groups[command.section].push(command);

  return groups;
}

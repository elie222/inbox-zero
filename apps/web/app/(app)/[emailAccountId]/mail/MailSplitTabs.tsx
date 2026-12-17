"use client";

import { useLingui } from "@lingui/react/macro";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { toast } from "sonner";
import { getMailCategories } from "@/app/(app)/[emailAccountId]/mail/MailSidebar";
import {
  NewSplitDialog,
  type ExistingSplit,
  type SplitDraft,
} from "@/app/(app)/[emailAccountId]/mail/NewSplitDialog";
import {
  SplitTabs,
  type MailSplitTab,
} from "@/app/(app)/[emailAccountId]/mail/SplitTabs";
import { useSplitCounts } from "@/app/(app)/[emailAccountId]/mail/use-split-counts";
import type { SystemType } from "@/generated/prisma/enums";
import { useLabels } from "@/hooks/useLabels";
import { useMailSettings } from "@/hooks/useMailSettings";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  buildMailSplitFromPromptAction,
  createMailSplitAction,
  deleteMailSplitAction,
  reorderMailSplitsAction,
  setMailSplitBundleAction,
  updateMailSplitAction,
} from "@/utils/actions/mail-split";
import { toggleRuleAction } from "@/utils/actions/rule";
import { createLabelAction } from "@/utils/actions/mail";
import {
  isGoogleProvider,
  isMicrosoftProvider,
} from "@/utils/email/provider-types";
import { getActionErrorMessage } from "@/utils/error";
import { GmailLabel } from "@/utils/gmail/label";
import type { MailSplitFilterDraft } from "@/utils/split-inbox/split-filters";
import { hiddenEmptySplitIds } from "@/utils/split-inbox/split-visibility";
import type {
  MailSplit,
  PortableLabelSplit,
} from "@/utils/split-inbox/split-query";
import type { EmailLabels } from "@/providers/email-label-types";

/**
 * The split tab bar and the dialog that creates, edits, and reorders splits.
 * Split editing state lives here, and the bar is memoized so thread
 * navigation doesn't re-render it.
 */
export const MailSplitTabs = memo(function MailSplitTabs({
  splits,
  activeSplitId,
  onSelectSplit,
  allSplitId,
  onOpenAllSettings,
  isAllAccounts,
  getSenders,
  countAccountIds,
  portableLabelSplits,
  labelsByAccount,
  leading,
  showDivider,
  tabsVisible = true,
  draft = null,
  onDraftDone,
  onHiddenSplitsChange,
}: {
  splits: (MailSplit & MailSplitTab)[];
  activeSplitId: string | null;
  onSelectSplit: (splitId: string | null) => void;
  allSplitId?: string;
  onOpenAllSettings?: () => void;
  isAllAccounts: boolean;
  /** Senders the user corresponds with, read when a split is described. */
  getSenders: () => string[];
  /** Accounts whose conversations each split's count covers. */
  countAccountIds: string[];
  portableLabelSplits?: PortableLabelSplit[];
  labelsByAccount?: Record<string, EmailLabels>;
  leading?: ReactNode;
  /** Shown once the list scrolls under the tabs. */
  showDivider: boolean;
  /** False keeps only the builder, for a split made while searching. */
  tabsVisible?: boolean;
  /** Opens the builder holding these conditions, e.g. the current search. */
  draft?: SplitDraft | null;
  /** The draft's builder closed; `saved` is true when the split was created. */
  onDraftDone?: (saved: boolean) => void;
  /** Splits left off the strip because they are empty, for Tab cycling. */
  onHiddenSplitsChange?: (ids: string[]) => void;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId, provider } = useAccount();
  const isGoogle = isGoogleProvider(provider);
  const isOutlook = isMicrosoftProvider(provider);
  const { userLabels: allLabels, mutate: mutateLabels } = useLabels();
  const { data: settings, mutate: mutateSettings } = useMailSettings();
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [editingSplitId, setEditingSplitId] = useState<string | null>(null);
  const countsById = useSplitCounts({
    accountIds: countAccountIds,
    splits,
    enabled: tabsVisible,
    portableLabelSplits,
    labelsByAccount,
  });

  const hiddenKey = hiddenEmptySplitIds({
    splits,
    countsById,
    activeSplitId,
  }).join("\0");
  useEffect(() => {
    onHiddenSplitsChange?.(hiddenKey ? hiddenKey.split("\0") : []);
  }, [hiddenKey, onHiddenSplitsChange]);

  const labelChoices = useMemo(
    () => [
      ...allLabels.map((label) => ({
        id: `label:${label.id}`,
        name: label.name,
        value: label.id,
      })),
      ...(isGoogle
        ? [
            {
              id: `label:${GmailLabel.IMPORTANT}`,
              name: "Important",
              value: GmailLabel.IMPORTANT,
              label: t`Important`,
            },
          ]
        : []),
    ],
    [allLabels, isGoogle, t],
  );
  const categoryChoices = useMemo(
    () =>
      getMailCategories({ isGoogle, isOutlook }).map((category) => ({
        id: `category:${category.type}`,
        name: category.name,
        value: category.type,
        label: i18n._(category.label),
      })),
    [i18n, isGoogle, isOutlook],
  );

  const savedSplits: ExistingSplit[] = useMemo(
    () =>
      (settings?.splits ?? []).map((split) => ({
        id: split.id,
        name: split.name,
        matchAll: split.matchAll,
        hideWhenEmpty: split.hideWhenEmpty,
        filters: split.filters,
      })),
    [settings?.splits],
  );
  const editingSplit =
    savedSplits.find((split) => split.id === editingSplitId) ?? null;

  const onCreate = useCallback(
    async (input: {
      name: string;
      matchAll: boolean;
      hideWhenEmpty: boolean;
      filters: MailSplitFilterDraft[];
    }) => {
      const result = await createMailSplitAction(emailAccountId, input);
      if (result?.serverError || result?.validationErrors) {
        toast.error(getActionErrorMessage(result));
        return false;
      }
      await mutateSettings();
      const split = result?.data?.split;
      if (draft) onDraftDone?.(true);
      if (split) onSelectSplit(split.id);
      return true;
    },
    [draft, emailAccountId, mutateSettings, onDraftDone, onSelectSplit],
  );

  const onUpdate = useCallback(
    async (input: {
      id: string;
      name: string;
      matchAll: boolean;
      hideWhenEmpty: boolean;
      filters: MailSplitFilterDraft[];
    }) => {
      const result = await updateMailSplitAction(emailAccountId, input);
      if (result?.serverError || result?.validationErrors) {
        toast.error(getActionErrorMessage(result));
        return false;
      }
      await mutateSettings();
      return true;
    },
    [emailAccountId, mutateSettings],
  );

  const onDescribe = useCallback(
    async (prompt: string) => {
      const result = await buildMailSplitFromPromptAction(emailAccountId, {
        prompt,
        options: [
          ...labelChoices.map((label) => ({
            id: label.id,
            name: label.name,
            kind: "LABEL" as const,
            value: label.value,
          })),
          ...categoryChoices.map((category) => ({
            id: category.id,
            name: category.name,
            kind: "CATEGORY" as const,
            value: category.value,
          })),
        ],
        senders: getSenders(),
      });
      if (result?.serverError || result?.validationErrors) {
        toast.error(getActionErrorMessage(result));
        return null;
      }
      return result?.data ?? null;
    },
    [categoryChoices, emailAccountId, getSenders, labelChoices],
  );

  const onReorder = useCallback(
    async (ids: string[]) => {
      // With no split picked, the first tab is shown, so moving another tab to
      // the front would otherwise switch the view.
      if (activeSplitId) onSelectSplit(activeSplitId);
      // Shown right away so a dropped tab doesn't jump back while saving.
      if (settings) {
        mutateSettings(
          { ...settings, splits: orderSplits(settings.splits, ids) },
          { revalidate: false },
        );
      }
      const result = await reorderMailSplitsAction(emailAccountId, { ids });
      await mutateSettings();
      if (result?.serverError || result?.validationErrors) {
        toast.error(getActionErrorMessage(result));
        return false;
      }
      return true;
    },
    [activeSplitId, emailAccountId, mutateSettings, onSelectSplit, settings],
  );

  const onDelete = useCallback(
    async (splitId: string) => {
      const result = await deleteMailSplitAction(emailAccountId, {
        id: splitId,
      });
      if (result?.serverError || result?.validationErrors) {
        toast.error(getActionErrorMessage(result));
        return false;
      }
      if (result?.data?.notificationsReset)
        toast.info(
          t`No split is left to notify about, so notifications are back to High priority.`,
        );
      if (activeSplitId === splitId) onSelectSplit(null);
      await mutateSettings();
      return true;
    },
    [activeSplitId, emailAccountId, mutateSettings, onSelectSplit, t],
  );

  const onToggleBundle = useCallback(
    async (splitId: string, bundleInInbox: boolean) => {
      if (!settings) return;
      const loadedSettings = settings;
      await mutateSettings(
        async (current) => {
          const result = await setMailSplitBundleAction(emailAccountId, {
            id: splitId,
            bundleInInbox,
          });
          if (result?.serverError || result?.validationErrors)
            throw new Error(getActionErrorMessage(result));
          const base = current ?? loadedSettings;
          return {
            ...base,
            splits: base.splits.map((split) =>
              split.id === splitId ? { ...split, bundleInInbox } : split,
            ),
          };
        },
        {
          optimisticData: (current) => {
            const base = current ?? loadedSettings;
            return {
              ...base,
              splits: base.splits.map((split) =>
                split.id === splitId ? { ...split, bundleInInbox } : split,
              ),
            };
          },
          revalidate: true,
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

  const onToggleSystemType = useCallback(
    async (systemType: SystemType, enabled: boolean) => {
      const result = await toggleRuleAction(emailAccountId, {
        systemType,
        enabled,
      });
      if (result?.serverError || result?.validationErrors) {
        toast.error(getActionErrorMessage(result));
        return false;
      }
      await Promise.all([mutateSettings(), mutateLabels()]);
      return true;
    },
    [emailAccountId, mutateLabels, mutateSettings],
  );

  const onCreateLabel = useCallback(
    async (name: string) => {
      const result = await createLabelAction(emailAccountId, { name });
      if (result?.serverError || result?.validationErrors || !result?.data) {
        toast.error(getActionErrorMessage(result));
        return null;
      }
      await mutateLabels();
      return result.data.id;
    },
    [emailAccountId, mutateLabels],
  );

  return (
    <>
      {tabsVisible && (
        <SplitTabs
          className={showDivider ? "border-border" : undefined}
          splits={splits}
          countsById={countsById}
          leading={leading}
          activeSplitId={activeSplitId}
          onSelect={onSelectSplit}
          allSplitId={allSplitId}
          onOpenAllSettings={onOpenAllSettings}
          onDelete={onDelete}
          onToggleBundle={
            settings?.bundleInbox && !isAllAccounts ? onToggleBundle : undefined
          }
          onReorder={isAllAccounts ? undefined : onReorder}
          onEdit={
            isAllAccounts
              ? undefined
              : (splitId) => {
                  setEditingSplitId(splitId);
                  setIsDialogOpen(true);
                }
          }
          onNewSplit={() => {
            setEditingSplitId(null);
            setIsDialogOpen(true);
          }}
          canCreateSplits={!isAllAccounts}
        />
      )}
      {!isAllAccounts && (
        <NewSplitDialog
          open={isDialogOpen || !!draft}
          onOpenChange={(open) => {
            setIsDialogOpen(open);
            if (!open) setEditingSplitId(null);
            if (!open && draft) onDraftDone?.(false);
          }}
          labels={labelChoices}
          categories={categoryChoices}
          existingSplits={savedSplits}
          editing={draft ? null : editingSplit}
          draft={draft}
          supportsStarred={!isOutlook}
          onCreate={onCreate}
          onUpdate={onUpdate}
          onDelete={onDelete}
          onReorder={onReorder}
          onEdit={setEditingSplitId}
          onDescribe={onDescribe}
          onToggleSystemType={onToggleSystemType}
          onCreateLabel={onCreateLabel}
        />
      )}
    </>
  );
});

/** Puts the given splits in that order within the slots they already hold. */
function orderSplits<T extends { id: string }>(splits: T[], ids: string[]) {
  const byId = new Map(splits.map((split) => [split.id, split]));
  const ordered = ids.flatMap((id) => byId.get(id) ?? []);
  const moved = new Set(ordered.map((split) => split.id));
  let next = 0;
  return splits.map((split) => (moved.has(split.id) ? ordered[next++] : split));
}

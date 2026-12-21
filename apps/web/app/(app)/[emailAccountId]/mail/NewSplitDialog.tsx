"use client";

import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  GripVerticalIcon,
  ChevronLeftIcon,
  Loader2Icon,
  PlusIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { MailSplitFilterKind, type SystemType } from "@/generated/prisma/enums";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  MAX_SPLIT_FILTERS,
  MAX_SUBJECT_FILTER_LENGTH,
  type MailSplitFilterDraft,
} from "@/utils/split-inbox/split-filters";
import { OLDER_THAN_OPTIONS } from "@/utils/split-inbox/split-query";
import {
  availableLibraryFilters,
  createdLabelFilters,
  findLibrarySplit as findMatchingLibrarySplit,
  libraryDefinition,
  SPLIT_LIBRARY,
  SPLIT_LIBRARY_CATEGORIES,
  type SplitLibraryEntry,
} from "@/utils/split-inbox/split-library";
import { cn } from "@/utils";

const YOUR_SPLITS = "Your splits";

const FIELDS = [
  { kind: MailSplitFilterKind.LABEL, label: msg`Has label` },
  { kind: MailSplitFilterKind.FROM, label: msg`From` },
  { kind: MailSplitFilterKind.TO, label: msg`Sent to` },
  { kind: MailSplitFilterKind.CC, label: msg`Cc` },
  { kind: MailSplitFilterKind.SUBJECT, label: msg`Subject` },
  { kind: MailSplitFilterKind.CATEGORY, label: msg`In category` },
  { kind: MailSplitFilterKind.UNREAD, label: msg`Is unread` },
  { kind: MailSplitFilterKind.STARRED, label: msg`Is starred` },
  { kind: MailSplitFilterKind.OLDER_THAN, label: msg`Older than` },
] as const;

/** `name` matches library splits and is sent to the AI; `label` is shown. */
export type SplitChoice = {
  id: string;
  name: string;
  value: string;
  label?: string;
};

export type ExistingSplit = {
  id: string;
  name: string;
  matchAll: boolean;
  hideWhenEmpty?: boolean;
  filters: { kind: MailSplitFilterKind; value: string | null }[];
};

/**
 * Conditions to open the builder with, such as the current search turned into
 * a split. `skipped` names the parts of the source no split condition can hold.
 */
export type SplitDraft = {
  name: string;
  matchAll: boolean;
  filters: MailSplitFilterDraft[];
  skipped: string[];
};

export type NewSplitDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  labels: SplitChoice[];
  categories: SplitChoice[];
  /** Splits already on the tab strip, so the library can show what's on. */
  existingSplits: ExistingSplit[];
  /** Set when the dialog was opened to change a split rather than add one. */
  editing: ExistingSplit | null;
  /** Opens the builder holding these conditions instead of the library. */
  draft?: SplitDraft | null;
  supportsStarred: boolean;
  onCreate: (split: {
    name: string;
    matchAll: boolean;
    hideWhenEmpty: boolean;
    filters: MailSplitFilterDraft[];
  }) => Promise<boolean>;
  onUpdate: (split: {
    id: string;
    name: string;
    matchAll: boolean;
    hideWhenEmpty: boolean;
    filters: MailSplitFilterDraft[];
  }) => Promise<boolean>;
  onDelete: (id: string) => Promise<boolean>;
  onReorder: (ids: string[]) => Promise<boolean>;
  onEdit: (id: string) => void;
  onDescribe: (prompt: string) => Promise<{
    filters: MailSplitFilterDraft[];
    name: string | null;
    matchAll: boolean;
  } | null>;
  onToggleSystemType?: (
    systemType: SystemType,
    enabled: boolean,
  ) => Promise<boolean>;
  /** Creates a label the app applies itself; resolves to its id. */
  onCreateLabel?: (name: string) => Promise<string | null>;
};

const EXAMPLES = [
  msg`unread mail from my accountant`,
  msg`receipts from Stripe`,
  msg`notifications I have not read`,
  msg`anything awaiting my reply`,
];

export function NewSplitDialog({
  open,
  onOpenChange,
  labels,
  categories,
  existingSplits,
  editing,
  draft,
  supportsStarred,
  onCreate,
  onUpdate,
  onDelete,
  onReorder,
  onEdit,
  onDescribe,
  onToggleSystemType,
  onCreateLabel,
}: NewSplitDialogProps) {
  const { t, i18n } = useLingui();
  const [mode, setMode] = useState<"library" | "build" | "describe">("library");
  const [category, setCategory] = useState(YOUR_SPLITS);
  const [detail, setDetail] = useState<SplitLibraryEntry | null>(null);
  const [conditions, setConditions] = useState<MailSplitFilterDraft[]>([]);
  const [matchAll, setMatchAll] = useState(true);
  const [hideWhenEmpty, setHideWhenEmpty] = useState(false);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  const moveSplit = async (id: string, targetId: string) => {
    if (isBusy || id === targetId || id === "all" || targetId === "all") return;
    const ids = existingSplits
      .filter((split) => split.id !== "all")
      .map((split) => split.id);
    const from = ids.indexOf(id);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    ids.splice(from, 1);
    ids.splice(to, 0, id);
    setIsBusy(true);
    try {
      await onReorder(ids);
    } finally {
      setIsBusy(false);
    }
  };

  const removeSplit = async (id: string) => {
    if (isBusy) return;
    setIsBusy(true);
    try {
      await onDelete(id);
    } finally {
      setIsBusy(false);
    }
  };

  const fields = useMemo(
    () =>
      FIELDS.filter(
        (field) =>
          supportsStarred || field.kind !== MailSplitFilterKind.STARRED,
      ),
    [supportsStarred],
  );

  const valueOptionsFor = useCallback(
    (kind: MailSplitFilterKind): SplitChoice[] => {
      if (kind === MailSplitFilterKind.LABEL) return labels;
      if (kind === MailSplitFilterKind.CATEGORY) return categories;
      if (kind === MailSplitFilterKind.OLDER_THAN) {
        return OLDER_THAN_OPTIONS.map((option) => ({
          id: option.value,
          name: option.name,
          label: getOlderThanLabel(option.value, i18n),
          value: option.value,
        }));
      }
      return [];
    },
    [categories, i18n, labels],
  );

  const defaultCondition = useCallback(
    (kind: MailSplitFilterKind): MailSplitFilterDraft => ({
      kind,
      value: valueOptionsFor(kind)[0]?.value ?? null,
    }),
    [valueOptionsFor],
  );

  /**
   * A new row starts on a field this account can actually fill in — seeding
   * "Has label" on an account with no labels would open the builder on a
   * condition that can't be saved.
   */
  const newCondition = useCallback((): MailSplitFilterDraft => {
    if (labels.length) return defaultCondition(MailSplitFilterKind.LABEL);
    if (categories.length)
      return defaultCondition(MailSplitFilterKind.CATEGORY);
    return defaultCondition(MailSplitFilterKind.UNREAD);
  }, [categories.length, defaultCondition, labels.length]);

  // Opening for an edit drops straight into the builder holding that split.
  useEffect(() => {
    if (!open) return;
    if (editing) {
      setMode("build");
      setConditions(
        editing.filters.map(({ kind, value }) => ({ kind, value })),
      );
      setMatchAll(editing.matchAll);
      setHideWhenEmpty(editing.hideWhenEmpty ?? false);
      setName(editing.name);
      setSkipped([]);
    } else if (draft) {
      setMode("build");
      setConditions(draft.filters);
      setMatchAll(draft.matchAll);
      setHideWhenEmpty(false);
      setName(draft.name);
      setSkipped(draft.skipped);
    } else {
      setMode("library");
      setCategory(YOUR_SPLITS);
      setConditions([]);
      setMatchAll(true);
      setHideWhenEmpty(false);
      setName("");
      setSkipped([]);
    }
    setDetail(null);
    setPrompt("");
  }, [draft, editing, open]);

  const describedName = useMemo(
    () =>
      conditions
        .map((c) => conditionLabel(i18n, c, labels, categories))
        .join(matchAll ? " · " : ` ${t`or`} `),
    [categories, conditions, i18n, labels, matchAll, t],
  );

  const libraryEntries = useMemo(() => {
    const labelsByName = new Map(
      labels.map((label) => [label.name.toLowerCase(), label.value]),
    );
    const categoriesByName = new Map(
      categories.map((choice) => [choice.name.toLowerCase(), choice.value]),
    );

    return SPLIT_LIBRARY.filter(
      (entry) =>
        entry.category === category &&
        (supportsStarred ||
          !entry.conditions.some((condition) => condition.kind === "STARRED")),
    ).flatMap((entry) => {
      const filters = availableLibraryFilters(entry, {
        labelsByName,
        categoriesByName,
      });
      return filters !== null ? [{ entry, filters }] : [];
    });
  }, [categories, category, labels, supportsStarred]);

  const findLibrarySplit = useCallback(
    (entry: SplitLibraryEntry, filters: MailSplitFilterDraft[]) =>
      findMatchingLibrarySplit(entry, filters, existingSplits),
    [existingSplits],
  );

  const close = () => onOpenChange(false);

  const save = async () => {
    if (!conditions.length || isBusy) return;
    setIsBusy(true);
    try {
      const payload = {
        name: name.trim() || describedName,
        matchAll,
        hideWhenEmpty,
        filters: conditions,
      };
      const saved = editing
        ? await onUpdate({ id: editing.id, ...payload })
        : await onCreate(payload);
      if (saved) close();
    } finally {
      setIsBusy(false);
    }
  };

  const toggleLibraryEntry = async (
    entry: SplitLibraryEntry,
    filters: MailSplitFilterDraft[],
  ) => {
    if (isBusy) return;
    setIsBusy(true);
    try {
      const existing = findLibrarySplit(entry, filters);
      if (entry.createsSystemType) {
        if (!onToggleSystemType) return;
        await onToggleSystemType(entry.createsSystemType, !existing);
        return;
      }
      if (existing) {
        await onDelete(existing.id);
        return;
      }
      let splitFilters = filters;
      if (entry.createsLabel && !filters.length) {
        // The label does not exist until the first reminder returns.
        const labelId = await onCreateLabel?.(entry.createsLabel);
        if (!labelId) return;
        splitFilters = createdLabelFilters(entry, labelId);
      }
      await onCreate({
        name: entry.name,
        matchAll: entry.matchAll ?? true,
        hideWhenEmpty: false,
        filters: splitFilters,
      });
    } finally {
      setIsBusy(false);
    }
  };

  const describe = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || isBusy) return;
    setIsBusy(true);
    try {
      const result = await onDescribe(trimmed);
      if (!result) return;
      // The conditions land in the builder rather than creating a split, so a
      // wrong guess costs a click instead of a tab the reader has to undo.
      setConditions(result.filters);
      setMatchAll(result.matchAll);
      if (result.name) setName(result.name);
      setMode("build");
    } finally {
      setIsBusy(false);
    }
  };

  const skippedText = skipped.join(" ");

  const title =
    mode === "build"
      ? editing
        ? t`Edit split`
        : t`Build a split`
      : mode === "describe"
        ? t`Describe this split`
        : t`New split inbox`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(
          "top-[9vh] flex max-h-[80vh] w-[620px] max-w-[94vw] translate-y-0 flex-col gap-0 overflow-hidden p-0",
          // The dialog primitive sets `md:w-full` and `sm:rounded-lg`; those
          // responsive variants outrank an unprefixed override in tailwind-merge.
          "rounded-2xl sm:rounded-2xl md:w-[620px]",
        )}
        hideCloseButton
      >
        <div className="flex shrink-0 items-center gap-2.5 border-border border-b px-4 py-3">
          {(mode !== "library" || detail) && (
            <Button
              type="button"
              aria-label={t`Back`}
              onClick={() => {
                if (detail) setDetail(null);
                else {
                  setMode("library");
                  if (!editing) setConditions([]);
                }
              }}
              variant="secondary"
              size="icon2xs"
            >
              <ChevronLeftIcon className="size-3.5" />
            </Button>
          )}
          <DialogTitle className="min-w-0 flex-1 truncate font-medium text-[15px] tracking-tight">
            {detail ? detail.name : title}
          </DialogTitle>
          <DialogDescription className="sr-only">
            <Trans>Add a filtered tab to your inbox.</Trans>
          </DialogDescription>
          <Button
            type="button"
            aria-label={t`Close`}
            onClick={close}
            variant="ghostMuted"
            size="icon2xs"
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>

        {detail ? (
          <LibraryDetail entry={detail} />
        ) : mode === "library" ? (
          <div className="flex min-h-0 flex-1 overflow-hidden">
            <div className="flex w-[142px] shrink-0 flex-col gap-0.5 overflow-y-auto border-border border-r bg-sidebar p-2 scrollbar-thin">
              <div className="px-2 pt-0.5 pb-1.5 font-medium text-[11px] text-muted-foreground">
                <Trans>Category</Trans>
              </div>
              {[YOUR_SPLITS, ...SPLIT_LIBRARY_CATEGORIES].map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setCategory(option)}
                  aria-current={option === category ? "true" : undefined}
                  className={cn(
                    "rounded-lg px-2 py-1.5 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    option === category
                      ? "bg-card font-medium text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.04),0_0_0_1px_rgba(17,24,39,0.05)]"
                      : "text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                  )}
                >
                  {option === YOUR_SPLITS ? t`Your splits` : option}
                </button>
              ))}
            </div>

            <div className="min-w-0 flex-1 overflow-y-auto p-3.5 scrollbar-thin">
              <div className="mb-3.5 grid grid-cols-2 gap-2.5">
                <RouteCard
                  icon={<PlusIcon className="size-3.5" />}
                  label={t`Build your own`}
                  onClick={() => {
                    setConditions(
                      conditions.length ? conditions : [newCondition()],
                    );
                    setMode("build");
                  }}
                />
                <RouteCard
                  icon={<SparklesIcon className="size-3.5" />}
                  label={t`Describe it`}
                  onClick={() => setMode("describe")}
                />
              </div>

              <div className="mb-2 font-medium text-[11px] text-muted-foreground">
                {category === YOUR_SPLITS ? t`Your splits` : category}
              </div>

              {category === YOUR_SPLITS ? (
                existingSplits.length ? (
                  <ul
                    className="space-y-1"
                    aria-label={t`Split order`}
                    aria-busy={isBusy}
                  >
                    {existingSplits.map((split, index) => (
                      <li
                        key={split.id}
                        className={cn(
                          "flex min-w-0 items-center gap-1 rounded-lg px-1 py-1.5",
                          dropTargetId === split.id
                            ? "bg-accent ring-1 ring-border"
                            : "hover:bg-muted/50",
                          draggedId === split.id && "opacity-50",
                        )}
                        onDragOver={(event) => {
                          if (!draggedId || isBusy || split.id === "all")
                            return;
                          event.preventDefault();
                          event.dataTransfer.dropEffect = "move";
                          setDropTargetId(split.id);
                        }}
                        onDragLeave={() => setDropTargetId(null)}
                        onDrop={(event) => {
                          event.preventDefault();
                          if (draggedId) moveSplit(draggedId, split.id);
                          setDraggedId(null);
                          setDropTargetId(null);
                        }}
                      >
                        <span
                          draggable={!isBusy && split.id !== "all"}
                          data-drag-split={split.id}
                          aria-hidden="true"
                          className={cn(
                            "p-1 text-muted-foreground",
                            split.id === "all"
                              ? "invisible"
                              : "cursor-grab active:cursor-grabbing",
                          )}
                          onDragStart={(event) => {
                            event.dataTransfer.setData("text/plain", split.id);
                            event.dataTransfer.effectAllowed = "move";
                            setDraggedId(split.id);
                          }}
                          onDragEnd={() => {
                            setDraggedId(null);
                            setDropTargetId(null);
                          }}
                        >
                          <GripVerticalIcon className="size-3.5" />
                        </span>
                        <button
                          type="button"
                          disabled={isBusy || !split.filters.length}
                          aria-label={t`Edit the ${split.name} split`}
                          onClick={() => onEdit(split.id)}
                          className="min-w-0 flex-1 truncate rounded text-left font-medium text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {split.name}
                        </button>
                        <Button
                          variant="ghostMuted"
                          size="iconXs"
                          aria-label={t`Move ${split.name} up`}
                          disabled={
                            isBusy ||
                            split.id === "all" ||
                            index === 0 ||
                            existingSplits[index - 1].id === "all"
                          }
                          onClick={() =>
                            moveSplit(split.id, existingSplits[index - 1].id)
                          }
                        >
                          <ArrowUpIcon className="size-3.5" />
                        </Button>
                        <Button
                          variant="ghostMuted"
                          size="iconXs"
                          aria-label={t`Move ${split.name} down`}
                          disabled={
                            isBusy ||
                            split.id === "all" ||
                            index === existingSplits.length - 1
                          }
                          onClick={() =>
                            moveSplit(split.id, existingSplits[index + 1].id)
                          }
                        >
                          <ArrowDownIcon className="size-3.5" />
                        </Button>
                        <Button
                          variant="ghostMuted"
                          size="iconXs"
                          disabled={isBusy || !split.filters.length}
                          aria-label={t`Turn off the ${split.name} split`}
                          onClick={() => removeSplit(split.id)}
                        >
                          <XIcon className="size-3.5" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-muted-foreground text-xs leading-relaxed">
                    <Trans>Splits you build yourself land here.</Trans>
                  </p>
                )
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  {libraryEntries.map(({ entry, filters }) => (
                    <LibraryTile
                      key={entry.name}
                      entry={entry}
                      on={!!findLibrarySplit(entry, filters)}
                      disabled={isBusy}
                      onInfo={() => setDetail(entry)}
                      onToggle={() => toggleLibraryEntry(entry, filters)}
                    />
                  ))}
                  {!libraryEntries.length && (
                    <p className="col-span-2 text-muted-foreground text-xs leading-relaxed">
                      <Trans>
                        Nothing here yet — these splits need labels this account
                        doesn&apos;t have.
                      </Trans>
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : mode === "build" ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-3.5 scrollbar-thin">
            <div className="mb-3 flex items-center gap-2 text-muted-foreground text-xs">
              <Trans>
                Show mail matching{" "}
                <select
                  aria-label={t`Match all or any condition`}
                  value={matchAll ? "all" : "any"}
                  onChange={(event) =>
                    setMatchAll(event.target.value === "all")
                  }
                  className="h-7 rounded-lg border border-border bg-background py-0 pr-8 pl-1.5 text-foreground text-xs outline-none transition-[color,box-shadow] focus:border-ring focus:ring-[3px] focus:ring-ring/50"
                >
                  <option value="all">{t`all`}</option>
                  <option value="any">{t`any`}</option>
                </select>{" "}
                of these conditions
              </Trans>
            </div>

            <div className="flex flex-col gap-2">
              {conditions.map((condition, index) => (
                <ConditionRow
                  // Rows are positional: two "Has label" rows are distinct only
                  // by where they sit, so the index is the identity.
                  key={index}
                  condition={condition}
                  fields={fields}
                  valueOptions={valueOptionsFor(condition.kind)}
                  onChangeField={(kind) =>
                    setConditions((current) =>
                      current.map((item, i) =>
                        i === index ? defaultCondition(kind) : item,
                      ),
                    )
                  }
                  onChangeValue={(value) =>
                    setConditions((current) =>
                      current.map((item, i) =>
                        i === index ? { ...item, value } : item,
                      ),
                    )
                  }
                  onRemove={() =>
                    setConditions((current) =>
                      current.filter((_, i) => i !== index),
                    )
                  }
                />
              ))}
            </div>

            {skipped.length ? (
              <p
                role="note"
                className="mt-3 rounded-lg border border-border bg-muted px-3 py-2 text-muted-foreground text-xs leading-relaxed"
              >
                <Trans>
                  A split can&apos;t hold these parts of the search, so they
                  were left out: {skippedText}
                </Trans>
              </p>
            ) : null}

            <button
              type="button"
              disabled={conditions.length >= MAX_SPLIT_FILTERS}
              onClick={() =>
                setConditions((current) =>
                  current.length < MAX_SPLIT_FILTERS
                    ? [...current, newCondition()]
                    : current,
                )
              }
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-primary text-xs hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <PlusIcon className="size-3.5" />
              <Trans>Add condition</Trans>
            </button>

            <label className="mt-3 flex items-center gap-2 text-muted-foreground text-xs">
              <input
                type="checkbox"
                checked={hideWhenEmpty}
                onChange={(event) => setHideWhenEmpty(event.target.checked)}
                className="size-3.5 accent-primary"
              />
              <Trans>Hide this split when it&apos;s empty</Trans>
            </label>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col p-3.5">
            <Textarea
              autoFocus
              rows={3}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t`Describe what should land in this split…`}
              maxLength={300}
              className="resize-none rounded-xl text-[13.5px]"
            />
            <div className="mt-3 flex flex-wrap gap-1.5">
              {EXAMPLES.map((descriptor) => {
                const example = i18n._(descriptor);
                return (
                  <button
                    key={example}
                    type="button"
                    onClick={() => setPrompt(example)}
                    className="rounded-full border border-border bg-muted px-2.5 py-1 text-[11.5px] text-muted-foreground hover:border-primary/25 hover:bg-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {example}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {(detail || mode === "build" || mode === "describe") && (
          <div className="flex shrink-0 items-center gap-2.5 border-border border-t bg-sidebar px-4 py-2.5">
            {detail ? (
              <>
                <div className="flex-1" />
                <Button
                  variant="gradient"
                  size="sm"
                  disabled={isBusy}
                  onClick={() => {
                    const filters = libraryFiltersFor(
                      detail,
                      labels,
                      categories,
                    );
                    if (filters) toggleLibraryEntry(detail, filters);
                    setDetail(null);
                  }}
                >
                  {findLibrarySplit(
                    detail,
                    libraryFiltersFor(detail, labels, categories) ?? [],
                  )
                    ? t`Turn off split`
                    : t`Turn on split`}
                </Button>
              </>
            ) : mode === "build" ? (
              <>
                <span className="shrink-0 text-muted-foreground text-xs">
                  <Trans>Split name</Trans>
                </span>
                <Input
                  aria-label={t`Split name`}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    save();
                  }}
                  placeholder={describedName || t`Name this split`}
                  maxLength={60}
                  className="h-8 w-[190px] shrink-0 text-xs"
                />
                <div className="flex-1" />
                <Button
                  variant="gradient"
                  size="sm"
                  disabled={!conditions.length || isBusy}
                  onClick={save}
                >
                  {editing ? t`Save changes` : t`Add split`}
                </Button>
              </>
            ) : mode === "describe" ? (
              <>
                <div className="flex-1" />
                <Button
                  variant="gradient"
                  size="sm"
                  disabled={!prompt.trim() || isBusy}
                  onClick={describe}
                >
                  {isBusy ? (
                    <>
                      <Loader2Icon className="mr-1.5 size-3.5 animate-spin" />
                      <Trans>Building…</Trans>
                    </>
                  ) : (
                    <Trans>Build it</Trans>
                  )}
                </Button>
              </>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RouteCard({
  icon,
  label,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left shadow-sm hover:border-primary/25 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex size-4.5 shrink-0 items-center justify-center text-primary">
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate font-medium text-[12.5px] text-primary">
        {label}
      </span>
    </button>
  );
}

function LibraryTile({
  entry,
  on,
  disabled,
  onInfo,
  onToggle,
}: {
  entry: SplitLibraryEntry;
  on: boolean;
  disabled: boolean;
  onInfo: () => void;
  onToggle: () => void;
}) {
  const { t } = useLingui();
  return (
    <div
      className={cn(
        "group flex min-w-0 items-center gap-2 rounded-xl border px-3 py-2.5",
        on
          ? "border-primary/25 bg-primary/5 text-primary"
          : "border-border bg-card text-foreground",
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        disabled={disabled}
        className="min-w-0 flex-1 truncate text-left font-medium text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {entry.name}
      </button>
      <button
        type="button"
        aria-label={t`What the ${entry.name} split does`}
        onClick={onInfo}
        className="hidden size-4.5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-focus-within:flex group-hover:flex"
      >
        <InfoGlyph />
      </button>
      <button
        type="button"
        aria-label={
          on
            ? t`Turn off the ${entry.name} split`
            : t`Turn on the ${entry.name} split`
        }
        onClick={onToggle}
        disabled={disabled}
        className={cn(
          "flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          on ? "text-primary" : "text-muted-foreground hover:text-foreground",
        )}
      >
        {on ? (
          <CheckIcon className="size-3.5" />
        ) : (
          <PlusIcon className="size-3.5" />
        )}
      </button>
    </div>
  );
}

function LibraryDetail({ entry }: { entry: SplitLibraryEntry }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
      <div className="p-4">
        <div className="mb-2 font-medium text-[11px] text-muted-foreground">
          <Trans>Definition</Trans>
        </div>
        <div className="flex flex-col gap-1.5">
          {libraryDefinition(entry).map((row) => (
            <div
              key={`${row.key}:${row.value}`}
              className="flex items-center gap-2.5 rounded-lg border border-border bg-muted px-3 py-2"
            >
              <span className="w-12 shrink-0 text-[11.5px] text-muted-foreground">
                {row.key}
              </span>
              <span className="truncate font-mono text-[12px] text-foreground">
                {row.value}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function ConditionRow({
  condition,
  fields,
  valueOptions,
  onChangeField,
  onChangeValue,
  onRemove,
}: {
  condition: MailSplitFilterDraft;
  fields: readonly { kind: MailSplitFilterKind; label: MessageDescriptor }[];
  valueOptions: SplitChoice[];
  onChangeField: (kind: MailSplitFilterKind) => void;
  onChangeValue: (value: string) => void;
  onRemove: () => void;
}) {
  const { t, i18n } = useLingui();
  const takesAddress =
    condition.kind === MailSplitFilterKind.FROM ||
    condition.kind === MailSplitFilterKind.TO ||
    condition.kind === MailSplitFilterKind.CC;
  const takesSubject = condition.kind === MailSplitFilterKind.SUBJECT;
  const takesNoValue =
    condition.kind === MailSplitFilterKind.UNREAD ||
    condition.kind === MailSplitFilterKind.STARRED;

  return (
    <div className="flex items-center gap-2">
      <select
        aria-label={t`Condition field`}
        value={condition.kind}
        onChange={(event) =>
          onChangeField(event.target.value as MailSplitFilterKind)
        }
        className="h-8 w-[132px] shrink-0 rounded-lg border border-border bg-background px-2 text-foreground text-xs outline-none transition-[color,box-shadow] focus:border-ring focus:ring-[3px] focus:ring-ring/50"
      >
        {fields.map((field) => (
          <option key={field.kind} value={field.kind}>
            {i18n._(field.label)}
          </option>
        ))}
      </select>

      {takesNoValue ? (
        <div className="min-w-0 flex-1" />
      ) : takesSubject ? (
        <Input
          value={condition.value ?? ""}
          onChange={(event) => onChangeValue(event.target.value)}
          placeholder={t`Words in the subject`}
          aria-label={t`Subject contains`}
          maxLength={MAX_SUBJECT_FILTER_LENGTH}
          className="h-8 min-w-0 flex-1 text-xs"
        />
      ) : takesAddress ? (
        <Input
          value={condition.value ?? ""}
          onChange={(event) => onChangeValue(event.target.value)}
          placeholder={t`name@company.com or @company.com`}
          aria-label={
            condition.kind === MailSplitFilterKind.TO
              ? t`Recipient`
              : condition.kind === MailSplitFilterKind.CC
                ? t`Cc recipient`
                : t`Sender`
          }
          className="h-8 min-w-0 flex-1 text-xs"
        />
      ) : (
        <select
          aria-label={t`Condition value`}
          value={condition.value ?? ""}
          onChange={(event) => onChangeValue(event.target.value)}
          className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-2 text-foreground text-xs outline-none transition-[color,box-shadow] focus:border-ring focus:ring-[3px] focus:ring-ring/50"
        >
          {valueOptions.map((option) => (
            <option key={option.id} value={option.value}>
              {option.label ?? option.name}
            </option>
          ))}
        </select>
      )}

      <Button
        type="button"
        aria-label={t`Remove condition`}
        onClick={onRemove}
        variant="destructiveGhost"
        size="iconXs"
      >
        <XIcon className="size-3.5" />
      </Button>
    </div>
  );
}

function InfoGlyph() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      className="size-3.5"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5" />
      <path d="M12 8h.01" />
    </svg>
  );
}

function libraryFiltersFor(
  entry: SplitLibraryEntry,
  labels: SplitChoice[],
  categories: SplitChoice[],
) {
  return availableLibraryFilters(entry, {
    labelsByName: new Map(
      labels.map((label) => [label.name.toLowerCase(), label.value]),
    ),
    categoriesByName: new Map(
      categories.map((choice) => [choice.name.toLowerCase(), choice.value]),
    ),
  });
}

function conditionLabel(
  i18n: I18n,
  condition: MailSplitFilterDraft,
  labels: SplitChoice[],
  categories: SplitChoice[],
): string {
  switch (condition.kind) {
    case MailSplitFilterKind.UNREAD:
      return i18n._(msg`Unread`);
    case MailSplitFilterKind.STARRED:
      return i18n._(msg`Starred`);
    case MailSplitFilterKind.FROM:
      return condition.value ?? i18n._(msg`From`);
    case MailSplitFilterKind.TO: {
      const recipient = condition.value;
      return recipient ? i18n._(msg`To ${recipient}`) : i18n._(msg`Sent to`);
    }
    case MailSplitFilterKind.CC: {
      const recipient = condition.value;
      return recipient ? i18n._(msg`Cc ${recipient}`) : i18n._(msg`Cc`);
    }
    case MailSplitFilterKind.SUBJECT: {
      const text = condition.value;
      return text ? i18n._(msg`Subject “${text}”`) : i18n._(msg`Subject`);
    }
    case MailSplitFilterKind.OLDER_THAN: {
      const age = condition.value
        ? getOlderThanLabel(condition.value, i18n)
        : "";
      return i18n._(msg`Older than ${age}`);
    }
    case MailSplitFilterKind.LABEL: {
      const choice = labels.find((label) => label.value === condition.value);
      return choice?.label ?? choice?.name ?? i18n._(msg`Label`);
    }
    case MailSplitFilterKind.CATEGORY: {
      const choice = categories.find(
        (category) => category.value === condition.value,
      );
      return choice?.label ?? choice?.name ?? i18n._(msg`Category`);
    }
  }
}

const OLDER_THAN_LABELS: Record<string, MessageDescriptor> = {
  "3d": msg`3 days`,
  "1w": msg`a week`,
  "1m": msg`a month`,
};

function getOlderThanLabel(value: string, i18n: I18n) {
  const label = OLDER_THAN_LABELS[value];
  return label ? i18n._(label) : value;
}

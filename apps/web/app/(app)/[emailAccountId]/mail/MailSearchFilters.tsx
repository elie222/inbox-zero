"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  buildMailSearchQuery,
  parseMailSearchQuery,
  SEARCH_IN_OPTIONS,
  toCommonMailSearchFields,
  type MailSearchFields,
} from "@/app/(app)/[emailAccountId]/mail/mail-search-query";
import {
  buildOutlookSearchQuery,
  OUTLOOK_SEARCH_IN_OPTIONS,
  parseOutlookSearchQuery,
} from "./outlook-search-query";
import { DATE_WITHIN_OPTIONS } from "./search-date-options";

export function MailSearchFiltersForm({
  filterDraft,
  searchFolders,
  searchLabels,
  searchVariant,
  onSearch,
}: {
  filterDraft: string;
  searchFolders: { name: string }[];
  searchLabels: { name: string }[];
  searchVariant: "gmail" | "outlook" | "common";
  onSearch: (query: string) => void;
}) {
  const { t, i18n } = useLingui();
  const isOutlook = searchVariant === "outlook";
  const prefix = isOutlook ? "outlook-search" : "mail-search";
  const wordsId = isOutlook
    ? "outlook-search-keywords"
    : "mail-search-has-words";
  const dateId = isOutlook
    ? "outlook-search-received"
    : "mail-search-date-within";
  const locations = isOutlook ? OUTLOOK_SEARCH_IN_OPTIONS : SEARCH_IN_OPTIONS;
  const groups = isOutlook
    ? [
        { key: "folder", label: t`Folders`, items: searchFolders },
        { key: "category", label: t`Categories`, items: searchLabels },
      ]
    : [{ key: "label", label: t`Labels`, items: searchLabels }];
  const [fields, setFields] = useState<MailSearchFields>(() => {
    if (!isOutlook) return parseMailSearchQuery(filterDraft);
    const { keywords, ...rest } = parseOutlookSearchQuery(filterDraft);
    return { ...rest, hasWords: keywords, excludeChats: false };
  });

  function update<Key extends keyof MailSearchFields>(
    key: Key,
    value: MailSearchFields[Key],
  ) {
    setFields((current) => ({ ...current, [key]: value }));
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isOutlook) {
      const { hasWords, excludeChats, ...rest } = fields;
      onSearch(buildOutlookSearchQuery({ ...rest, keywords: hasWords }));
      return;
    }
    onSearch(
      buildMailSearchQuery(
        searchVariant === "common" ? toCommonMailSearchFields(fields) : fields,
      ),
    );
  }

  return (
    <form
      aria-label={t`Search options`}
      className="grid gap-3"
      onSubmit={handleSubmit}
    >
      <FilterField id={`${prefix}-from`} label={t`From`}>
        <Input
          id={`${prefix}-from`}
          value={fields.from}
          onChange={(event) => update("from", event.target.value)}
          className={mailControlClassName}
        />
      </FilterField>

      <FilterField id={`${prefix}-to`} label={t`To`}>
        <Input
          id={`${prefix}-to`}
          value={fields.to}
          onChange={(event) => update("to", event.target.value)}
          className={mailControlClassName}
        />
      </FilterField>

      <FilterField id={`${prefix}-subject`} label={t`Subject`}>
        <Input
          id={`${prefix}-subject`}
          value={fields.subject}
          onChange={(event) => update("subject", event.target.value)}
          className={mailControlClassName}
        />
      </FilterField>

      <FilterField
        id={wordsId}
        label={isOutlook ? t`Keywords` : t`Has the words`}
      >
        <Input
          id={wordsId}
          value={fields.hasWords}
          onChange={(event) => update("hasWords", event.target.value)}
          className={mailControlClassName}
        />
      </FilterField>

      <FilterField id={`${prefix}-doesnt-have`} label={t`Doesn't have`}>
        <Input
          id={`${prefix}-doesnt-have`}
          value={fields.doesntHave}
          onChange={(event) => update("doesntHave", event.target.value)}
          className={mailControlClassName}
        />
      </FilterField>

      {searchVariant !== "common" ? (
        <>
          <FilterField id={`${prefix}-size`} label={t`Size`}>
            <div className="grid grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)_auto] items-center gap-2">
              <Select
                value={fields.sizeComparison}
                onValueChange={(value) =>
                  update(
                    "sizeComparison",
                    value === "less" ? "less" : "greater",
                  )
                }
              >
                <SelectTrigger
                  id={`${prefix}-size`}
                  type="button"
                  aria-label={t`Size comparison`}
                  className={mailSelectTriggerClassName}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="greater">
                    <Trans>greater than</Trans>
                  </SelectItem>
                  <SelectItem value="less">
                    <Trans>less than</Trans>
                  </SelectItem>
                </SelectContent>
              </Select>
              <Input
                type="number"
                min="0"
                step="any"
                inputMode="decimal"
                aria-label={t`Size amount`}
                value={fields.sizeValue}
                onChange={(event) => update("sizeValue", event.target.value)}
                className={mailControlClassName}
              />
              <Select
                value={fields.sizeUnit}
                onValueChange={(value) =>
                  update("sizeUnit", value === "KB" ? "KB" : "MB")
                }
              >
                <SelectTrigger
                  type="button"
                  aria-label={t`Size unit`}
                  className={`${mailSelectTriggerClassName} w-20`}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="MB">MB</SelectItem>
                  <SelectItem value="KB">KB</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </FilterField>

          <FilterField
            id={dateId}
            label={isOutlook ? t`Received` : t`Date within`}
          >
            <div className="grid grid-cols-[10rem_minmax(0,1fr)] items-center gap-2">
              <Select
                value={fields.dateWithin}
                onValueChange={(value) => {
                  const next = DATE_WITHIN_OPTIONS.find(
                    (option) => option.value === value,
                  );
                  if (next) update("dateWithin", next.value);
                }}
              >
                <SelectTrigger
                  id={dateId}
                  type="button"
                  aria-label={t`Date range`}
                  className={mailSelectTriggerClassName}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {DATE_WITHIN_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {i18n._(option.name)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Input
                type="date"
                aria-label={t`Date`}
                value={fields.date}
                onChange={(event) => update("date", event.target.value)}
                className={mailControlClassName}
              />
            </div>
          </FilterField>

          <FilterField id={`${prefix}-in`} label={t`Search`}>
            <Select
              value={fields.searchIn}
              onValueChange={(value) => update("searchIn", value)}
            >
              <SelectTrigger
                id={`${prefix}-in`}
                type="button"
                className={mailSelectTriggerClassName}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {locations.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {i18n._(option.name)}
                  </SelectItem>
                ))}
                {groups.map(({ key, label, items }) =>
                  items.length ? (
                    <SelectGroup key={key}>
                      <SelectLabel>{label}</SelectLabel>
                      {items.map(({ name }) => (
                        <SelectItem key={name} value={`${key}:${name}`}>
                          {name}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  ) : null,
                )}
              </SelectContent>
            </Select>
          </FilterField>

          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-1">
            <div className="flex items-center gap-2">
              <Checkbox
                id={`${prefix}-has-attachment`}
                checked={fields.hasAttachment}
                onCheckedChange={(checked) =>
                  update("hasAttachment", checked === true)
                }
              />
              <Label
                htmlFor={`${prefix}-has-attachment`}
                className="font-normal text-sm"
              >
                <Trans>Has attachment</Trans>
              </Label>
            </div>
            {searchVariant === "gmail" ? (
              <div className="flex items-center gap-2">
                <Checkbox
                  id={`${prefix}-exclude-chats`}
                  checked={fields.excludeChats}
                  onCheckedChange={(checked) =>
                    update("excludeChats", checked === true)
                  }
                />
                <Label
                  htmlFor={`${prefix}-exclude-chats`}
                  className="font-normal text-sm"
                >
                  <Trans>Don't include chats</Trans>
                </Label>
              </div>
            ) : null}
          </div>
        </>
      ) : null}

      <div className="flex justify-end pt-1">
        <Button type="submit" variant="gradient" size="sm">
          <Trans>Search</Trans>
        </Button>
      </div>
    </form>
  );
}

function FilterField({
  id,
  label,
  children,
}: {
  id: string;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-[7.25rem_minmax(0,1fr)] items-center gap-x-3">
      <Label htmlFor={id} className="font-normal text-muted-foreground text-sm">
        {label}
      </Label>
      {children}
    </div>
  );
}

const mailControlClassName = "h-8 text-xs";
const mailSelectTriggerClassName = "h-8 w-full text-xs";

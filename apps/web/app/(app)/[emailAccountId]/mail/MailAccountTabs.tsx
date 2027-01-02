"use client";

import { useLingui } from "@lingui/react/macro";
import { LayersIcon } from "lucide-react";
import { motion } from "motion/react";
import { memo, useEffect, type PointerEvent, type ReactNode } from "react";
import type { GetEmailAccountsResponse } from "@/app/api/user/email-accounts/route";
import { ProfileImage } from "@/components/ProfileImage";
import { Button } from "@/components/ui/button";
import { cn } from "@/utils";
import { useAccountReorder } from "./use-account-reorder";

export const MailAccountTabs = memo(function MailAccountTabs({
  accounts,
  activeAccountId,
  pendingAccountId,
  onSelectAccount,
  onSelectAll,
}: {
  accounts: GetEmailAccountsResponse["emailAccounts"];
  /** `null` is All. */
  activeAccountId: string | null;
  /** A tab whose inbox is still loading; `null` is All. */
  pendingAccountId?: string | null;
  onSelectAccount: (id: string) => void;
  onSelectAll: () => void;
}) {
  const { t } = useLingui();
  const {
    listRef: tabsRef,
    drag,
    orderedAccounts,
    suppressClickRef,
    trackAccountPress,
  } = useAccountReorder(accounts, "horizontal");
  // The picked tab shows as selected right away, even while its inbox loads.
  const selectedAccountId =
    pendingAccountId === undefined ? activeAccountId : pendingAccountId;

  const activeIndex =
    activeAccountId === null
      ? 0
      : orderedAccounts.findIndex((account) => account.id === activeAccountId) +
        1;

  useEffect(() => {
    if (activeIndex === 0 && activeAccountId !== null) return;
    tabsRef.current?.children[activeIndex]?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [activeIndex, activeAccountId, tabsRef]);

  return (
    <nav
      aria-label={t`Accounts`}
      className="mail-account-tabs fixed inset-x-0 top-0 flex h-[--mail-account-tabs-height] items-center border-border border-b bg-sidebar pr-2"
    >
      <div
        ref={tabsRef}
        className="relative flex min-w-0 items-center gap-1 overflow-x-auto overscroll-x-contain px-0.5 [-webkit-app-region:no-drag] [scrollbar-width:thin]"
      >
        <AccountTab
          active={activeAccountId === null}
          selected={selectedAccountId === null}
          label={t`All accounts`}
          shortLabel={t`All`}
          icon={<LayersIcon aria-hidden className="size-4 shrink-0" />}
          onSelect={() => {
            if (!suppressClickRef.current) onSelectAll();
          }}
        />
        {orderedAccounts.map((account) => (
          <motion.div
            key={account.id}
            data-account-id={account.id}
            layout={drag ? "position" : false}
            transition={{ duration: 0.15, ease: "easeOut" }}
            className={cn(
              "flex shrink-0 select-none [&_img]:pointer-events-none",
              drag?.id === account.id && "opacity-40",
            )}
            onPointerDown={(event: PointerEvent<HTMLDivElement>) =>
              trackAccountPress(event, account.id)
            }
          >
            <AccountTab
              active={activeAccountId === account.id}
              selected={selectedAccountId === account.id}
              label={account.email}
              icon={
                <span aria-hidden className="shrink-0">
                  <ProfileImage
                    className="size-4 text-[10px]"
                    image={account.image}
                    label={account.email}
                    size={16}
                  />
                </span>
              }
              onSelect={() => {
                if (!suppressClickRef.current) onSelectAccount(account.id);
              }}
            />
          </motion.div>
        ))}
      </div>
    </nav>
  );
});

function AccountTab({
  active,
  selected,
  label,
  shortLabel,
  icon,
  onSelect,
}: {
  active: boolean;
  selected: boolean;
  label: string;
  shortLabel?: string;
  icon: ReactNode;
  onSelect: () => void;
}) {
  return (
    <Button
      variant="ghostMuted"
      size="xs"
      aria-current={active ? "page" : undefined}
      aria-label={shortLabel ? label : undefined}
      title={label}
      className={cn(
        "max-w-64 shrink-0 gap-1.5 rounded-md border px-2 focus-visible:ring-inset focus-visible:ring-offset-0",
        !shortLabel && "cursor-grab active:cursor-grabbing",
        selected
          ? "border-border bg-background text-foreground shadow-sm"
          : "border-transparent",
      )}
      onClick={selected ? undefined : onSelect}
      onKeyDown={(event) => {
        // Let Enter activate the focused tab instead of opening a message.
        if (event.key !== "Enter") return;
        event.preventDefault();
        event.stopPropagation();
        if (!selected) onSelect();
      }}
    >
      {icon}
      <span className="truncate">{shortLabel ?? label}</span>
    </Button>
  );
}

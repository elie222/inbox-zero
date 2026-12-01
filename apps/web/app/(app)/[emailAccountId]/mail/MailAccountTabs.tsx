"use client";

import { useLingui } from "@lingui/react/macro";
import { LayersIcon } from "lucide-react";
import { memo, useEffect, useRef, type ReactNode } from "react";
import type { GetEmailAccountsResponse } from "@/app/api/user/email-accounts/route";
import { ProfileImage } from "@/components/ProfileImage";
import { Button } from "@/components/ui/button";
import { cn } from "@/utils";

export const MailAccountTabs = memo(function MailAccountTabs({
  accounts,
  activeAccountId,
  onSelectAccount,
  onSelectAll,
}: {
  accounts: GetEmailAccountsResponse["emailAccounts"];
  activeAccountId: string | null;
  onSelectAccount: (id: string) => void;
  onSelectAll: () => void;
}) {
  const { t } = useLingui();
  const tabsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const activeIndex =
      activeAccountId === null
        ? 0
        : accounts.findIndex((account) => account.id === activeAccountId) + 1;
    if (activeIndex === 0 && activeAccountId !== null) return;

    tabsRef.current?.children[activeIndex]?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [accounts, activeAccountId]);

  return (
    <nav
      aria-label={t`Accounts`}
      className="mail-account-tabs fixed inset-x-0 top-0 z-20 flex h-[--mail-account-tabs-height] items-center border-border border-b bg-sidebar pr-2"
    >
      <div
        ref={tabsRef}
        className="flex min-w-0 items-center gap-1 overflow-x-auto overscroll-x-contain px-0.5 [-webkit-app-region:no-drag] [scrollbar-width:thin]"
      >
        <AccountTab
          active={activeAccountId === null}
          label={t`All accounts`}
          shortLabel={t`All`}
          icon={<LayersIcon aria-hidden className="size-4 shrink-0" />}
          onSelect={onSelectAll}
        />
        {accounts.map((account) => (
          <AccountTab
            key={account.id}
            active={activeAccountId === account.id}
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
            onSelect={() => onSelectAccount(account.id)}
          />
        ))}
      </div>
    </nav>
  );
});

function AccountTab({
  active,
  label,
  shortLabel,
  icon,
  onSelect,
}: {
  active: boolean;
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
        active
          ? "border-border bg-background text-foreground shadow-sm"
          : "border-transparent",
      )}
      onClick={active ? undefined : onSelect}
      onKeyDown={(event) => {
        // Let Enter activate the focused tab instead of opening a message.
        if (event.key !== "Enter") return;
        event.preventDefault();
        event.stopPropagation();
        if (!active) onSelect();
      }}
    >
      {icon}
      <span className="truncate">{shortLabel ?? label}</span>
    </Button>
  );
}

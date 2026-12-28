"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { MailAccountSwitcherTrigger } from "@inboxzero/mail-ui/MailAccountSwitcherTrigger";
import {
  memo,
  type PointerEvent,
  type ReactNode,
  useRef,
  useState,
} from "react";
import { motion } from "motion/react";
import Link from "next/link";
import {
  CheckIcon,
  ChevronsUpDownIcon,
  LogOutIcon,
  PlusIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import type { GetEmailAccountsResponse } from "@/app/api/user/email-accounts/route";
import { AllAccountsSelectionDialog } from "@/app/(app)/[emailAccountId]/mail/AllAccountsSelectionDialog";
import { ProfileImage } from "@/components/ProfileImage";
import { Kbd } from "@/components/Kbd";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { RailTooltip } from "@/app/(app)/[emailAccountId]/mail/MailSidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAccount } from "@/providers/EmailAccountProvider";
import { useAccounts } from "@/hooks/useAccounts";
import {
  formatShortcutKeys,
  getShortcut,
  getShortcutHint,
} from "@/lib/shortcuts/registry";
import { getMailAccountUrl } from "@/app/(app)/[emailAccountId]/mail/mail-account-url";
import { getInboxZeroDesktopApp } from "@/utils/desktop-app";
import { logOut } from "@/utils/user";
import { cn } from "@/utils";
import { useAccountReorder } from "./use-account-reorder";

export const MailAccountSwitcher = memo(function MailAccountSwitcher({
  isAllAccounts,
  isDesktopApp,
  onSelectAccount,
  onSelectAll,
  collapsed = false,
}: {
  isAllAccounts: boolean;
  isDesktopApp: boolean;
  onSelectAccount: (accountId: string) => void;
  onSelectAll: () => void;
  /** Icon-only rail: the trigger shrinks to the account avatar. */
  collapsed?: boolean;
}) {
  const { t } = useLingui();
  const { data, mutate } = useAccounts();
  const { emailAccount } = useAccount();
  const [isSelectionOpen, setIsSelectionOpen] = useState(false);

  if (!data) return null;

  const activeLabel = isAllAccounts
    ? t`All accounts`
    : emailAccount?.name || emailAccount?.email || t`Choose account`;
  const activeEmail =
    !isAllAccounts && emailAccount?.name ? emailAccount.email : null;
  let activeIcon: ReactNode = null;
  if (isAllAccounts) {
    activeIcon = <AllAccountsIcon />;
  } else if (emailAccount) {
    activeIcon = (
      <ProfileImage
        className="size-8"
        image={emailAccount.image}
        label={emailAccount.name || emailAccount.email}
      />
    );
  }

  return (
    <div className="mt-2 shrink-0 border-border border-t pt-2">
      <DropdownMenu>
        <RailTooltip label={collapsed ? activeLabel : null}>
          <DropdownMenuTrigger asChild>
            <MailAccountSwitcherTrigger
              icon={activeIcon}
              indicator={
                <ChevronsUpDownIcon className="size-4 text-muted-foreground" />
              }
              label={activeLabel}
              email={activeEmail}
              collapsed={collapsed}
            />
          </DropdownMenuTrigger>
        </RailTooltip>
        <DropdownMenuContent
          align="start"
          className="w-[--radix-dropdown-menu-trigger-width] min-w-72 rounded-2xl p-2 shadow-xl"
          // A focused trigger reopens the menu on ArrowUp/ArrowDown, which
          // would swallow mail list navigation after closing the switcher.
          onCloseAutoFocus={(event) => event.preventDefault()}
          side="top"
          sideOffset={8}
        >
          {data.emailAccounts.length > 1 ? (
            <>
              <div className="flex items-stretch gap-1">
                <DropdownMenuItem
                  className="min-w-0 flex-1 gap-3 rounded-xl p-3"
                  onSelect={onSelectAll}
                >
                  <AllAccountsIcon className="size-10" />
                  <span className="flex-1 font-medium">
                    <Trans>All accounts</Trans>
                  </span>
                  {isAllAccounts && <CurrentAccountCheck />}
                  {isDesktopApp && (
                    <Kbd className="shrink-0">
                      {getShortcutHint("switchAllAccounts")}
                    </Kbd>
                  )}
                </DropdownMenuItem>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuItem
                      aria-label={t`Choose accounts`}
                      className="w-10 justify-center rounded-xl p-0 text-muted-foreground"
                      onSelect={() => setIsSelectionOpen(true)}
                    >
                      <SlidersHorizontalIcon />
                    </DropdownMenuItem>
                  </TooltipTrigger>
                  <TooltipContent side="right">
                    <Trans>Choose accounts</Trans>
                  </TooltipContent>
                </Tooltip>
              </div>
              <DropdownMenuSeparator />
            </>
          ) : null}
          <AccountList
            accounts={data.emailAccounts}
            activeAccountId={isAllAccounts ? null : (emailAccount?.id ?? null)}
            isDesktopApp={isDesktopApp}
            onSelect={onSelectAccount}
          />
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild className="gap-3 rounded-xl p-3">
            <Link href="/accounts">
              <MenuItemIcon>
                <PlusIcon />
              </MenuItemIcon>
              <span className="font-medium text-muted-foreground">
                <Trans>Add or manage accounts</Trans>
              </span>
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem
            className="gap-3 rounded-xl p-3"
            onSelect={() => logOut(window.location.origin)}
          >
            <MenuItemIcon>
              <LogOutIcon />
            </MenuItemIcon>
            <span className="font-medium text-muted-foreground">
              <Trans>Sign out</Trans>
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {isSelectionOpen ? (
        <AllAccountsSelectionDialog
          emailAccounts={data.emailAccounts}
          onClose={() => setIsSelectionOpen(false)}
          onSaved={mutate}
        />
      ) : null}
    </div>
  );
});

/**
 * Accounts can be held and dragged into a new order, like split tabs. The
 * list lives inside the menu content, so closing the menu ends any drag.
 */
function AccountList({
  accounts,
  activeAccountId,
  isDesktopApp,
  onSelect,
}: {
  accounts: EmailAccount[];
  activeAccountId: string | null;
  isDesktopApp: boolean;
  onSelect: (accountId: string) => void;
}) {
  const {
    listRef,
    drag,
    orderedAccounts,
    suppressClickRef,
    trackAccountPress,
  } = useAccountReorder(accounts, "vertical");

  return (
    <div ref={listRef} className="relative">
      {orderedAccounts.map((account, index) => (
        <motion.div
          data-account-id={account.id}
          key={account.id}
          layout={drag ? "position" : false}
          transition={ITEM_MOVE_TRANSITION}
          className={cn(drag?.id === account.id && "opacity-40")}
        >
          <AccountItem
            account={account}
            isActive={account.id === activeAccountId}
            isDesktopApp={isDesktopApp}
            onPress={(event) => trackAccountPress(event, account.id)}
            onSelect={onSelect}
            shouldSuppressSelect={() => suppressClickRef.current}
            shortcutKey={
              isDesktopApp
                ? getShortcut("switchAccount").keys[index]
                : undefined
            }
          />
        </motion.div>
      ))}
    </div>
  );
}

function AccountItem({
  account,
  isActive,
  isDesktopApp,
  onPress,
  onSelect,
  shouldSuppressSelect,
  shortcutKey,
}: {
  account: EmailAccount;
  isActive: boolean;
  isDesktopApp: boolean;
  onPress: (event: PointerEvent<HTMLDivElement>) => void;
  onSelect: (accountId: string) => void;
  shouldSuppressSelect: () => boolean;
  shortcutKey: string | undefined;
}) {
  // Radix onSelect receives a CustomEvent without metaKey/ctrlKey.
  const openInNewWindow = useRef(false);

  return (
    <DropdownMenuItem
      className="select-none gap-3 rounded-xl p-3"
      onPointerDown={(event) => {
        openInNewWindow.current =
          isDesktopApp && isDesktopNewWindowClick(event);
        onPress(event);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          openInNewWindow.current =
            isDesktopApp && isDesktopNewWindowClick(event);
        }
      }}
      onSelect={(event) => {
        if (shouldSuppressSelect()) {
          // Keeps the menu open on the reordered list.
          event.preventDefault();
          return;
        }
        const shouldOpenWindow = openInNewWindow.current;
        openInNewWindow.current = false;
        if (shouldOpenWindow) {
          const openWindow = getInboxZeroDesktopApp()?.openWindow;
          if (openWindow) {
            openWindow(getMailAccountUrl(account.id, "")).catch(() => {});
            return;
          }
        }
        onSelect(account.id);
      }}
    >
      <ProfileImage
        className="size-10"
        image={account.image}
        label={account.name || account.email}
      />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">
          {account.name || account.email}
        </span>
        {account.name ? (
          <span className="block truncate text-muted-foreground text-xs">
            {account.email}
          </span>
        ) : null}
      </span>
      {isActive && <CurrentAccountCheck />}
      {shortcutKey && (
        <Kbd className="shrink-0">
          {formatShortcutKeys({
            ...getShortcut("switchAccount"),
            display: [shortcutKey.replace("mod+", "modorctrl+")],
          })}
        </Kbd>
      )}
    </DropdownMenuItem>
  );
}

function CurrentAccountCheck() {
  const { t } = useLingui();
  return (
    <CheckIcon aria-label={t`Current account`} className="size-4 shrink-0" />
  );
}

// Matches the account avatar width so every row's label lines up.
function MenuItemIcon({ children }: { children: ReactNode }) {
  return (
    <span className="flex w-10 shrink-0 justify-center text-muted-foreground">
      {children}
    </span>
  );
}

function AllAccountsIcon({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "flex size-8 shrink-0 items-center justify-center gap-0.5 rounded-full bg-muted",
        className,
      )}
    >
      <span className="size-2 rounded-full bg-blue-600" />
      <span className="size-2 rounded-full bg-violet-500" />
      <span className="size-2 rounded-full bg-emerald-500" />
    </span>
  );
}

function isDesktopNewWindowClick(event: {
  metaKey: boolean;
  ctrlKey: boolean;
}) {
  return event.metaKey || event.ctrlKey;
}

type EmailAccount = GetEmailAccountsResponse["emailAccounts"][number];

const ITEM_MOVE_TRANSITION = { duration: 0.15, ease: "easeOut" } as const;

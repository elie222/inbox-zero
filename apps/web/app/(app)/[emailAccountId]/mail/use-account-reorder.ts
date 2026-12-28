"use client";

import { useLingui } from "@lingui/react/macro";
import { type PointerEvent, useEffect, useRef } from "react";
import { toast } from "sonner";
import type { GetEmailAccountsResponse } from "@/app/api/user/email-accounts/route";
import { useAccounts } from "@/hooks/useAccounts";
import { reorderEmailAccountsAction } from "@/utils/actions/all-accounts";
import { getActionErrorMessage } from "@/utils/error";
import { getInboxZeroDesktopApp } from "@/utils/desktop-app";
import { resetEmailAccountsInflight } from "@/utils/fetch-email-accounts";
import { useDragReorder } from "./use-drag-reorder";

type Accounts = GetEmailAccountsResponse["emailAccounts"];
type Axis = "horizontal" | "vertical";

export function useAccountReorder(accounts: Accounts, axis: Axis) {
  const { t } = useLingui();
  const { data, mutate } = useAccounts();
  const listRef = useRef<HTMLDivElement>(null);
  const scope = accountSet(accounts.map(({ id }) => id));
  const { drag, suppressClickRef, trackPress } = useDragReorder(scope);

  useEffect(() => {
    if (axis !== "horizontal") return;
    return getInboxZeroDesktopApp()?.onAccountOrder?.((ids) => {
      if (accountSet(ids) !== scope) return;
      mutate(
        (current) => {
          if (
            !current ||
            accountSet(current.emailAccounts.map(({ id }) => id)) !== scope
          )
            return current;
          return {
            ...current,
            emailAccounts: orderAccounts(current.emailAccounts, ids),
          };
        },
        { revalidate: false },
      );
    });
  }, [axis, mutate, scope]);

  async function refreshOrder() {
    const refresh = getInboxZeroDesktopApp()?.refreshAccountOrder;
    if (refresh) {
      // Retry a failed confirmation once for all windows. Never repeat the write.
      for (let attempt = 0; attempt < 2; attempt++) {
        if (await refresh().catch(() => false)) return;
      }
    }
    resetEmailAccountsInflight();
    await mutate();
  }

  async function saveOrder(emailAccountIds: string[]) {
    if (data) {
      mutate(
        {
          ...data,
          emailAccounts: orderAccounts(data.emailAccounts, emailAccountIds),
        },
        { revalidate: false },
      );
    }
    // The action may commit while its response is stalled. Check once during
    // a long wait and again on settlement in case the commit came later.
    const timer = setTimeout(refreshOrder, 10_000);
    const result = await reorderEmailAccountsAction({ emailAccountIds }).catch(
      () => null,
    );
    clearTimeout(timer);
    if (!result || result.serverError || result.validationErrors) {
      toast.error(
        getActionErrorMessage(result ?? {}, t`Failed to save account order`),
      );
    }
    await refreshOrder();
  }

  const trackAccountPress = (event: PointerEvent<HTMLElement>, id: string) => {
    if (accounts.length < 2) return;
    const initial = accounts.map((account) => account.id);
    const orderAt = (pointer: globalThis.PointerEvent, order: string[]) =>
      orderForPointer(listRef.current, axis, pointer, id, order);

    trackPress(event, {
      start: (pointer) => ({ id, order: orderAt(pointer, initial) ?? initial }),
      orderForPointer: (pointer, current) => orderAt(pointer, current.order),
      commit: (order) => {
        if (order.some((value, index) => value !== initial[index]))
          saveOrder(order);
      },
    });
  };

  return {
    listRef,
    drag,
    orderedAccounts: drag ? orderAccounts(accounts, drag.order) : accounts,
    suppressClickRef,
    trackAccountPress,
  };
}

function accountSet(ids: string[]) {
  return JSON.stringify([...ids].sort());
}

function orderAccounts(accounts: Accounts, ids: string[]) {
  const accountsById = new Map(
    accounts.map((account) => [account.id, account]),
  );
  return ids.flatMap((id) => accountsById.get(id) ?? []);
}

// Use layout offsets so an account sliding to its new position doesn't
// move the drop target. Only the individual accounts have data-account-id.
function orderForPointer(
  container: HTMLElement | null,
  axis: Axis,
  pointer: globalThis.PointerEvent,
  id: string,
  order: string[],
) {
  if (!container) return null;
  const bounds = container.getBoundingClientRect();
  const horizontal = axis === "horizontal";
  const position = horizontal
    ? pointer.clientX - bounds.left + container.scrollLeft
    : pointer.clientY - bounds.top + container.scrollTop;
  for (const item of container.querySelectorAll<HTMLElement>(
    "[data-account-id]",
  )) {
    const targetId = item.dataset.accountId;
    if (!targetId || targetId === id) continue;
    const start = horizontal ? item.offsetLeft : item.offsetTop;
    const size = horizontal ? item.offsetWidth : item.offsetHeight;
    if (position < start || position > start + size) continue;

    const next = order.filter((value) => value !== id);
    const after = position > start + size / 2;
    const index = next.indexOf(targetId) + (after ? 1 : 0);
    if (order.indexOf(id) === index) return null;
    next.splice(index, 0, id);
    return next;
  }
  return null;
}

"use client";

import { useLingui } from "@lingui/react/macro";
import { type PointerEvent, useEffect, useRef } from "react";
import { toast } from "sonner";
import type { GetEmailAccountsResponse } from "@/app/api/user/email-accounts/route";
import { useAccounts } from "@/hooks/useAccounts";
import { reorderEmailAccountsAction } from "@/utils/actions/all-accounts";
import { getActionErrorMessage } from "@/utils/error";
import { getInboxZeroDesktopApp } from "@/utils/desktop-app";
import {
  resetEmailAccountsInflight,
  subscribeEmailAccounts,
} from "@/utils/fetch-email-accounts";
import { useDragReorder } from "./use-drag-reorder";

type Accounts = GetEmailAccountsResponse["emailAccounts"];
type Axis = "horizontal" | "vertical";

export function useAccountReorder(accounts: Accounts, axis: Axis) {
  const { t } = useLingui();
  const { mutate } = useAccounts();
  const listRef = useRef<HTMLDivElement>(null);
  const scope = accountSet(accounts.map(({ id }) => id));
  const { drag, suppressClickRef, trackPress } = useDragReorder(scope);

  useEffect(() => {
    if (axis !== "horizontal") return;
    const onOrder = getInboxZeroDesktopApp()?.onAccountOrder;
    if (!onOrder) return;
    // A window can mount or finish its own newer read while the desktop
    // request is in flight. Resolve the ambiguity with a fresh local read.
    let lastLocalRead = Date.now();
    const unsubscribe = subscribeEmailAccounts(() => {
      lastLocalRead = Date.now();
    });
    const stop = onOrder((confirmation) => {
      const { ids } = confirmation;
      const interruptedRead = resetEmailAccountsInflight();
      if (
        interruptedRead ||
        !ids ||
        confirmation.startedAt <= lastLocalRead ||
        accountSet(ids) !== scope
      ) {
        mutate();
        return;
      }
      mutate((current) => reorderSnapshot(current, ids, scope), {
        revalidate: false,
      });
      if (confirmation.retryLocally) mutate();
    });
    return () => {
      stop();
      unsubscribe();
    };
  }, [axis, mutate, scope]);

  async function saveOrder(emailAccountIds: string[]) {
    const refresh = getInboxZeroDesktopApp()?.beginAccountReorder?.();
    async function refreshOrder() {
      if (refresh && (await refresh().catch(() => false))) return;
      resetEmailAccountsInflight();
      await mutate();
    }

    // Account metadata may have changed since pointerdown. Keep the exact
    // snapshot we wrote so a failed save can't roll back a newer edit.
    let edit:
      | {
          previous: GetEmailAccountsResponse;
          optimistic: GetEmailAccountsResponse;
        }
      | undefined;
    mutate(
      (current) => {
        const optimistic = reorderSnapshot(current, emailAccountIds, scope);
        if (current && optimistic && optimistic !== current)
          edit = { previous: current, optimistic };
        return optimistic;
      },
      { revalidate: false },
    );
    // The action may commit while its response is stalled. Check once during
    // a long wait and again on settlement in case the commit came later.
    const timer = setTimeout(refreshOrder, 10_000);
    const result = await reorderEmailAccountsAction({ emailAccountIds }).catch(
      () => null,
    );
    clearTimeout(timer);
    if (!result || result.serverError || result.validationErrors) {
      mutate(
        (current) =>
          edit && current === edit.optimistic ? edit.previous : current,
        { revalidate: false },
      );
      // A rejected permutation may include a removed account. A successful
      // order-only confirmation cannot restore the saving window's membership.
      if (refresh) {
        resetEmailAccountsInflight();
        mutate();
      }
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

function reorderSnapshot(
  current: GetEmailAccountsResponse | undefined,
  ids: string[],
  scope: string,
) {
  if (
    !current ||
    accountSet(current.emailAccounts.map(({ id }) => id)) !== scope
  )
    return current;
  return {
    ...current,
    emailAccounts: orderAccounts(current.emailAccounts, ids),
  };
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

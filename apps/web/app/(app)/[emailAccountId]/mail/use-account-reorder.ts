"use client";

import { useLingui } from "@lingui/react/macro";
import { type PointerEvent, useEffect, useRef } from "react";
import { toast } from "sonner";
import type { GetEmailAccountsResponse } from "@/app/api/user/email-accounts/route";
import { useAccounts } from "@/hooks/useAccounts";
import { reorderEmailAccountsAction } from "@/utils/actions/all-accounts";
import { getActionErrorMessage } from "@/utils/error";
import { useDragReorder } from "./use-drag-reorder";

type Accounts = GetEmailAccountsResponse["emailAccounts"];
type Axis = "horizontal" | "vertical";

export function useAccountReorder(accounts: Accounts, axis: Axis) {
  const { t } = useLingui();
  const { data, mutate } = useAccounts();
  const listRef = useRef<HTMLDivElement>(null);
  const { drag, suppressClickRef, trackPress } = useDragReorder();

  // Electron keeps one page per inbox. Apply the saved order in other
  // views without triggering a separate account fetch in each one.
  useEffect(() => {
    if (
      !data ||
      axis !== "horizontal" ||
      typeof BroadcastChannel === "undefined"
    )
      return;
    const current = data.emailAccounts.map(({ id }) => id);
    const scope = orderChannel(current);
    const channel = new BroadcastChannel(scope);
    channel.onmessage = ({ data: ids }: MessageEvent<unknown>) => {
      if (
        !Array.isArray(ids) ||
        ids.length !== current.length ||
        !ids.every((id) => typeof id === "string") ||
        ids.every((id, index) => id === current[index]) ||
        orderChannel(ids) !== scope
      )
        return;
      mutate(
        { ...data, emailAccounts: orderAccounts(data.emailAccounts, ids) },
        { revalidate: false },
      );
    };
    return () => channel.close();
  }, [axis, data, mutate]);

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
    const result = await reorderEmailAccountsAction({ emailAccountIds }).catch(
      () => null,
    );
    mutate();
    if (!result || result.serverError || result.validationErrors) {
      toast.error(
        getActionErrorMessage(result ?? {}, t`Failed to save account order`),
      );
    } else if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(orderChannel(emailAccountIds));
      channel.postMessage(emailAccountIds);
      channel.close();
    }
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

function orderChannel(ids: string[]) {
  return `inbox-zero-account-order:${JSON.stringify([...ids].sort())}`;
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

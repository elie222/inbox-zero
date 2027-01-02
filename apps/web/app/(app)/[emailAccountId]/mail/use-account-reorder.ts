"use client";

import { useLingui } from "@lingui/react/macro";
import { type PointerEvent, useEffect, useMemo, useRef } from "react";
import useSWR from "swr";
import { toast } from "sonner";
import type { GetEmailAccountsResponse } from "@/app/api/user/email-accounts/route";
import { useAccounts } from "@/hooks/useAccounts";
import {
  acceptsAccountOrder,
  retireAccountPreview,
} from "@/utils/account-order-preview";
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

// Store only a transient preview outside the confirmed account cache. A
// failed or late save can dismiss its own preview, never restore old data.
function useOrderPreview(stage: "drag" | "save") {
  return useSWR<{ ids: string[]; key: symbol; firstRead?: number } | null>(
    `mail-account-order-preview-${stage}`,
    null,
  );
}

export function useMailAccounts() {
  const { data, mutate } = useAccounts();
  const { data: dragging } = useOrderPreview("drag");
  const { data: saving } = useOrderPreview("save");
  const preview = dragging ?? saving;
  const ordered = useMemo(() => {
    if (!data || !preview) return data;
    return reorderSnapshot(data, preview.ids, accountSet(preview.ids));
  }, [data, preview]);
  return { data: ordered, mutate };
}

// Keep listening even when the tab strip is hidden for a single account.
export function useAccountOrderSync() {
  const { data, mutate } = useAccounts();
  const { mutate: preview } = useOrderPreview("save");
  const scope = accountSet(data?.emailAccounts.map(({ id }) => id) ?? []);
  useEffect(() => {
    const desktop = getInboxZeroDesktopApp();
    if (!desktop?.onAccountOrder) return;
    // Only trust a read we saw start after the latest local refresh. An
    // earlier result may be a fallback from a previous queued read.
    let firstRead: number | undefined;
    const start = desktop.onAccountOrderRead?.((id) => {
      firstRead ??= id;
      preview(
        (pending) =>
          pending && pending.firstRead === undefined
            ? { ...pending, firstRead: id }
            : pending,
        { revalidate: false },
      );
    });
    const unsubscribe = subscribeEmailAccounts(() => {
      firstRead = undefined;
    });
    const stop = desktop.onAccountOrder((confirmation) => {
      const { ids } = confirmation;
      const interruptedRead = resetEmailAccountsInflight();
      if (
        !ids ||
        !acceptsAccountOrder(
          firstRead,
          confirmation.readId,
          interruptedRead,
          accountSet(ids) === scope,
        )
      ) {
        mutate();
        return;
      }
      mutate((current) => reorderSnapshot(current, ids, scope), {
        revalidate: false,
      });
      // A peer may have saved while this window's response is still pending.
      preview(
        (pending) =>
          pending &&
          retireAccountPreview(pending, {
            kind: "confirmation",
            readId: confirmation.readId,
          })
            ? null
            : pending,
        { revalidate: false },
      );
      if (confirmation.retryLocally) mutate();
    });
    return () => {
      start?.();
      stop();
      unsubscribe();
    };
  }, [mutate, preview, scope]);
}

export function useAccountReorder(accounts: Accounts, axis: Axis) {
  const { t } = useLingui();
  const { mutate } = useAccounts();
  const { mutate: preview } = useOrderPreview("save");
  const { mutate: showDrag } = useOrderPreview("drag");
  const listRef = useRef<HTMLDivElement>(null);
  const scope = accountSet(accounts.map(({ id }) => id));
  const { drag, suppressClickRef, trackPress } = useDragReorder(scope);

  async function saveOrder(emailAccountIds: string[]) {
    const confirmation = getInboxZeroDesktopApp()
      ?.beginAccountReorder?.()
      ?.catch(() => false);
    async function reload() {
      resetEmailAccountsInflight();
      await mutate();
    }

    const key = Symbol("account reorder");
    preview({ ids: emailAccountIds, key }, { revalidate: false });
    const clear = () =>
      preview(
        (current) =>
          current && retireAccountPreview(current, { kind: "settle", key })
            ? null
            : current,
        {
          revalidate: false,
        },
      );
    // The action may commit while its response is stalled. Check once during
    // a long wait and again on settlement in case the commit came later.
    const timer = setTimeout(async () => {
      clear();
      if (!confirmation || !(await confirmation)) reload();
    }, 10_000);
    const result = await reorderEmailAccountsAction({ emailAccountIds }).catch(
      () => null,
    );
    if (!result || result.serverError || result.validationErrors) {
      clear();
      // A rejected permutation may include a removed account. A successful
      // order-only confirmation cannot restore the saving window's membership.
      if (confirmation) reload();
      toast.error(
        getActionErrorMessage(result ?? {}, t`Failed to save account order`),
      );
    }
    try {
      if (!(await confirmation)) await reload();
    } finally {
      clearTimeout(timer);
      clear();
    }
  }

  const trackAccountPress = (event: PointerEvent<HTMLElement>, id: string) => {
    if (accounts.length < 2) return;
    const initial = accounts.map((account) => account.id);
    const orderAt = (pointer: globalThis.PointerEvent, order: string[]) =>
      orderForPointer(listRef.current, axis, pointer, id, order);

    const key = Symbol("account drag");
    trackPress(event, {
      preview: (ids) => {
        if (ids) showDrag({ ids, key }, { revalidate: false });
        else
          showDrag((current) => (current?.key === key ? null : current), {
            revalidate: false,
          });
      },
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

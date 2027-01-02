// A gesture only arms observation. Renderer code cannot request a read,
// keep a refresh handle, or initiate any work without a server action.
export function observeAccountOrderSaves(refresh: () => Promise<boolean>) {
  const waiting = new Map<number, (id: number | null) => void>();
  const active = new Map<number, () => void>();
  return {
    expectSave(contentsId: number) {
      waiting.get(contentsId)?.(null);
      return new Promise<boolean>((resolve) => {
        const deadline = setTimeout(
          () => waiting.get(contentsId)?.(null),
          5000,
        );
        waiting.set(contentsId, (id) => {
          clearTimeout(deadline);
          waiting.delete(contentsId);
          if (id === null) return resolve(false);
          const stalled = setTimeout(refresh, 10_000);
          active.set(id, () => {
            active.delete(id);
            clearTimeout(stalled);
            resolve(refresh());
          });
        });
      });
    },
    sent({
      id,
      webContentsId,
      method,
      requestHeaders,
    }: {
      id: number;
      webContentsId?: number;
      method: string;
      requestHeaders: Record<string, string>;
    }) {
      if (
        webContentsId === undefined ||
        method !== "POST" ||
        !waiting.has(webContentsId)
      )
        return;
      if (
        Object.keys(requestHeaders).some(
          (key) => key.toLowerCase() === "next-action",
        )
      )
        waiting.get(webContentsId)?.(id);
    },
    finished({ id }: { id: number }) {
      active.get(id)?.();
    },
  };
}

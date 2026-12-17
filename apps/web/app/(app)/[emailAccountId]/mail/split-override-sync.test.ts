import { describe, expect, it, vi } from "vitest";
import { createSplitOverrideSync } from "./split-override-sync";

describe("createSplitOverrideSync", () => {
  it("records the move once queued and writes back the earlier state on undo", async () => {
    const save = vi
      .fn()
      .mockResolvedValueOnce([
        { threadId: "t1", important: true },
        { threadId: "t2", important: null },
      ])
      .mockResolvedValueOnce([]);
    const sync = createSplitOverrideSync({ important: false, save });

    sync.onApplied([{ threadId: "t1" }, { threadId: "t2" }]);
    expect(save).toHaveBeenCalledWith([
      { threadId: "t1", important: false },
      { threadId: "t2", important: false },
    ]);

    sync.onUndone([{ threadId: "t1" }, { threadId: "t2" }]);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1][0]).toEqual([
      { threadId: "t1", important: true },
      { threadId: "t2", important: null },
    ]);
  });

  it("clears the record on undo when saving the earlier state failed", async () => {
    const onError = vi.fn();
    const save = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([]);
    const sync = createSplitOverrideSync({ important: true, save, onError });

    sync.onApplied([{ threadId: "t1" }]);
    sync.onUndone([{ threadId: "t1" }]);

    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(onError).toHaveBeenCalled();
    expect(save.mock.calls[1][0]).toEqual([
      { threadId: "t1", important: null },
    ]);
  });
});

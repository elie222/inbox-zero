import chunk from "lodash/chunk";
import type { ThreadSplitOverride } from "@/utils/split-inbox/thread-overrides";

type SaveOverrides = (
  overrides: ThreadSplitOverride[],
) => Promise<ThreadSplitOverride[] | undefined>;

const MAX_PER_CALL = 500;

/**
 * Keeps the server's record of a Move to Important / Move to Other in step
 * with a move the mail engine made: the record is written once the move is
 * queued, and undo writes back what each conversation had before, so a
 * conversation moved twice and undone once keeps its first move.
 */
export function createSplitOverrideSync({
  important,
  save,
  onError,
}: {
  important: boolean;
  save: SaveOverrides;
  onError?: (error: unknown) => void;
}) {
  let previous: Promise<Map<string, boolean | null>> = Promise.resolve(
    new Map(),
  );

  const saveAll = async (overrides: ThreadSplitOverride[]) => {
    const before: ThreadSplitOverride[] = [];
    for (const part of chunk(overrides, MAX_PER_CALL))
      before.push(...((await save(part)) ?? []));
    return before;
  };

  return {
    onApplied(targets: { threadId: string }[]) {
      previous = saveAll(
        targets.map(({ threadId }) => ({ threadId, important })),
      )
        .then(
          (before) =>
            new Map(before.map((item) => [item.threadId, item.important])),
        )
        .catch((error) => {
          onError?.(error);
          return new Map();
        });
    },
    onUndone(targets: { threadId: string }[]) {
      previous
        .then((before) =>
          saveAll(
            targets.map(({ threadId }) => ({
              threadId,
              important: before.get(threadId) ?? null,
            })),
          ),
        )
        .catch((error) => onError?.(error));
    },
  };
}

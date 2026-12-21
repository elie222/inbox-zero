import {
  getReplyDraftSessionId,
  type ReplyDraftMode,
} from "@/utils/mail-engine/reply-drafts";

export type PopOutMode = "reply" | "replyAll" | "forward";

/**
 * Superhuman puts two commands on Shift+R: Pop Out Reply with a conversation
 * open, the No Reply filter in the conversation list. The split layout always
 * shows a conversation, so there the list counts once it has the focus.
 */
export function resolveShiftR({
  hasOpenThread,
  layout,
  targetInList,
  isMailOverlayOpen,
  canFilterList,
  canFilterNoReply,
}: {
  hasOpenThread: boolean;
  layout: "list" | "split";
  /** The key was pressed inside the split layout's list. */
  targetInList: boolean;
  isMailOverlayOpen: boolean;
  canFilterList: boolean;
  canFilterNoReply: boolean;
}): "popOut" | "toggleFilter" | null {
  if (isMailOverlayOpen) return null;
  const inList = layout === "split" && targetInList;
  if (hasOpenThread && !inList) return "popOut";
  if (canFilterList && canFilterNoReply) return "toggleFilter";
  return null;
}

/**
 * The message and composer mode a pop-out key starts, or null when it must
 * leave no request behind: nothing to answer, a dialog in front, or that
 * composer already in its own window (no inline composer would claim it, and
 * a later one would pop out unasked).
 */
export function resolvePopOutTarget({
  mode,
  composeTargetMessageId,
  isMailOverlayOpen,
  poppedOutDraftSessionId,
}: {
  mode: PopOutMode;
  composeTargetMessageId: string | undefined;
  isMailOverlayOpen: boolean;
  poppedOutDraftSessionId: string | undefined;
}): { messageId: string; draftMode: ReplyDraftMode } | null {
  if (!composeTargetMessageId || isMailOverlayOpen) return null;
  const draftMode: ReplyDraftMode = mode === "forward" ? "forward" : "reply";
  if (
    poppedOutDraftSessionId &&
    getReplyDraftSessionId(composeTargetMessageId, draftMode) ===
      poppedOutDraftSessionId
  )
    return null;
  return { messageId: composeTargetMessageId, draftMode };
}

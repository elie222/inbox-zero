import { ActionType } from "@/generated/prisma/enums";

export const SENDING_ACTION_TYPES = [
  ActionType.REPLY,
  ActionType.SEND_EMAIL,
  ActionType.FORWARD,
] satisfies ActionType[];

export function isSendingActionType(actionType: ActionType) {
  return SENDING_ACTION_TYPES.some(
    (sendingActionType) => sendingActionType === actionType,
  );
}

// True when the action delivers mail or email data to a destination written
// into the rule itself, as opposed to replying to whoever sent the email.
export function actionSendsToChosenDestination(action: {
  type: ActionType;
  fields?: {
    to?: string | null;
    cc?: string | null;
    bcc?: string | null;
  } | null;
}) {
  if (action.type === ActionType.CALL_WEBHOOK) return true;
  if (!isSendingActionType(action.type)) return false;
  if (action.type === ActionType.FORWARD) return true;

  return [action.fields?.to, action.fields?.cc, action.fields?.bcc].some(
    (recipient) => !!recipient?.trim(),
  );
}

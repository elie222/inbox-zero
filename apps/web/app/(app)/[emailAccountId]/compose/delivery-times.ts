import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { z } from "zod";
import { ONE_HOUR_MS } from "@/utils/date";

const deliveryTimeSchema = z.string().datetime({ offset: true });
const SEND_LATER_MORNING_HOUR = 8;
const SEND_LATER_AFTERNOON_HOUR = 13;

export type SendLaterPreset = {
  id: string;
  label: MessageDescriptor;
  date: Date;
};

export function getSendLaterPresets(now: Date): SendLaterPreset[] {
  const candidates: SendLaterPreset[] = [
    {
      id: "in-1-hour",
      label: msg`In 1 hour`,
      date: new Date(now.getTime() + ONE_HOUR_MS),
    },
    {
      id: "in-3-hours",
      label: msg`In 3 hours`,
      date: new Date(now.getTime() + 3 * ONE_HOUR_MS),
    },
    {
      id: "tomorrow-morning",
      label: msg`Tomorrow morning`,
      date: atLocalHour(now, 1, SEND_LATER_MORNING_HOUR),
    },
    {
      id: "tomorrow-afternoon",
      label: msg`Tomorrow afternoon`,
      date: atLocalHour(now, 1, SEND_LATER_AFTERNOON_HOUR),
    },
    {
      id: "monday-morning",
      label: msg`Monday morning`,
      date: atLocalHour(now, daysUntilNextMonday(now), SEND_LATER_MORNING_HOUR),
    },
  ];

  const seen = new Set<number>();
  return candidates.filter((preset) => {
    const key = preset.date.getTime();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function getReminderAfterSendTimeChange(
  sendAt: string,
  remindAt: string,
) {
  if (
    sendAt &&
    remindAt &&
    new Date(sendAt).getTime() >= new Date(remindAt).getTime()
  ) {
    return "";
  }
  return remindAt;
}

export function parseDeliveryTimes(
  sendAt: string,
  remindAt: string,
):
  | { valid: false; error: MessageDescriptor }
  | { valid: true; sendAt: string | null; remindAt: string | null } {
  const sendDate =
    typeof sendAt === "string" && sendAt ? new Date(sendAt) : null;
  const reminderDate =
    typeof remindAt === "string" && remindAt ? new Date(remindAt) : null;
  if (
    typeof sendAt !== "string" ||
    (sendAt && !deliveryTimeSchema.safeParse(sendAt).success)
  ) {
    return {
      valid: false,
      error: msg`Choose a valid send time, or clear Send later to send now.`,
    };
  }
  if (
    typeof remindAt !== "string" ||
    (remindAt && !deliveryTimeSchema.safeParse(remindAt).success)
  ) {
    return {
      valid: false,
      error: msg`Choose a valid reminder time, or clear the reminder.`,
    };
  }
  return {
    valid: true,
    sendAt: sendDate?.toISOString() ?? null,
    remindAt: reminderDate?.toISOString() ?? null,
  };
}

function atLocalHour(now: Date, daysFromNow: number, hour: number) {
  const date = new Date(now);
  date.setDate(date.getDate() + daysFromNow);
  date.setHours(hour, 0, 0, 0);
  return date;
}

function daysUntilNextMonday(now: Date) {
  return (8 - now.getDay()) % 7 || 7;
}

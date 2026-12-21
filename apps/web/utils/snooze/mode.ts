import { SnoozeMode } from "@/generated/prisma/enums";

/** The wire name of a snooze mode, as the mail engine, API and MCP use it. */
export type SnoozeModeName = "regardless" | "if_no_reply" | "someday";

export const SNOOZE_MODE_NAMES = [
  "regardless",
  "if_no_reply",
  "someday",
] as const satisfies readonly SnoozeModeName[];

const TO_MODE: Record<SnoozeModeName, SnoozeMode> = {
  regardless: SnoozeMode.REGARDLESS,
  if_no_reply: SnoozeMode.IF_NO_REPLY,
  someday: SnoozeMode.SOMEDAY,
};

/** Absent means `regardless`, how every snooze behaved before modes existed. */
export function toSnoozeMode(name?: SnoozeModeName | null): SnoozeMode {
  return name ? TO_MODE[name] : SnoozeMode.REGARDLESS;
}

export function toSnoozeModeName(mode: SnoozeMode): SnoozeModeName {
  switch (mode) {
    case SnoozeMode.IF_NO_REPLY:
      return "if_no_reply";
    case SnoozeMode.SOMEDAY:
      return "someday";
    default:
      return "regardless";
  }
}

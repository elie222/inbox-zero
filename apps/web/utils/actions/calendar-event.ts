"use server";

import { actionClient } from "@/utils/actions/safe-action";
import {
  draftCalendarEventBody,
  shareAvailabilityBody,
} from "@/utils/actions/calendar-event.validation";
import {
  calendarEventInputSchema,
  createEventForAccount,
} from "@/utils/calendar/create-event";
import { draftCalendarEventFromMessages } from "@/utils/calendar/event-draft";
import { getShareAvailability } from "@/utils/calendar/share-availability";
import { createEmailProvider } from "@/utils/email/provider";

// Proposes an event for the open conversation. Nothing is saved.
export const draftCalendarEventAction = actionClient
  .metadata({ name: "draftCalendarEvent" })
  .inputSchema(draftCalendarEventBody)
  .action(
    async ({
      ctx: { emailAccountId, provider, logger },
      parsedInput: { messageIds },
    }) => {
      const emailProvider = await createEmailProvider({
        emailAccountId,
        provider,
        logger,
      });
      return draftCalendarEventFromMessages({
        emailAccountId,
        emailProvider,
        messageIds,
        logger,
      });
    },
  );

// Saves the event the user confirmed and invites its guests.
export const createCalendarEventAction = actionClient
  .metadata({ name: "createCalendarEvent" })
  .inputSchema(calendarEventInputSchema)
  .action(async ({ ctx: { emailAccountId, logger }, parsedInput }) =>
    createEventForAccount({ emailAccountId, input: parsedInput, logger }),
  );

export const getShareAvailabilityAction = actionClient
  .metadata({ name: "getShareAvailability" })
  .inputSchema(shareAvailabilityBody)
  .action(
    async ({
      ctx: { emailAccountId, logger },
      parsedInput: { durationMinutes, timeZone },
    }) =>
      getShareAvailability({
        emailAccountId,
        logger,
        durationMinutes,
        fallbackTimeZone: timeZone,
      }),
  );

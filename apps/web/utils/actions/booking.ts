"use server";

import { actionClient } from "@/utils/actions/safe-action";
import {
  createBookingLinkBody,
  deleteBookingLinkBody,
  updateBookingAvailabilityBody,
  updateBookingLinkActionBody,
  updateDefaultAvailabilityBody,
} from "@/utils/actions/booking.validation";
import {
  createBookingLink,
  deleteBookingLink,
  updateBookingAvailability,
  updateBookingLink,
  updateDefaultAvailability,
} from "@/utils/booking/manage";

export const createBookingLinkAction = actionClient
  .metadata({ name: "createBookingLink" })
  .inputSchema(createBookingLinkBody)
  .action(({ ctx: { emailAccountId }, parsedInput }) =>
    createBookingLink({ emailAccountId, input: parsedInput }),
  );

export const updateBookingLinkAction = actionClient
  .metadata({ name: "updateBookingLink" })
  .inputSchema(updateBookingLinkActionBody)
  .action(({ ctx: { emailAccountId }, parsedInput }) =>
    updateBookingLink({ emailAccountId, input: parsedInput }),
  );

export const deleteBookingLinkAction = actionClient
  .metadata({ name: "deleteBookingLink" })
  .inputSchema(deleteBookingLinkBody)
  .action(({ ctx: { emailAccountId }, parsedInput: { id } }) =>
    deleteBookingLink({ emailAccountId, id }),
  );

export const updateBookingAvailabilityAction = actionClient
  .metadata({ name: "updateBookingAvailability" })
  .inputSchema(updateBookingAvailabilityBody)
  .action(({ ctx: { emailAccountId }, parsedInput }) =>
    updateBookingAvailability({ emailAccountId, input: parsedInput }),
  );

// Edits the account's default availability schedule directly, independent of a
// booking link. The same schedule constrains AI-suggested meeting times and any
// booking link, so users without a booking link can still set their hours.
export const updateDefaultAvailabilityAction = actionClient
  .metadata({ name: "updateDefaultAvailability" })
  .inputSchema(updateDefaultAvailabilityBody)
  .action(({ ctx: { emailAccountId }, parsedInput }) =>
    updateDefaultAvailability({ emailAccountId, input: parsedInput }),
  );

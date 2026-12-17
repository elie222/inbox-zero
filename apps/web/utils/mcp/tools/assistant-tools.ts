import { env } from "@/env";
import { z } from "zod";
import { ActionType, DraftReplyConfidence } from "@/generated/prisma/enums";
import {
  createBookingLinkBody,
  updateBookingAvailabilityBody,
  updateBookingLinkActionBody,
  updateDefaultAvailabilityBody,
} from "@/utils/actions/booking.validation";
import { updateTimezoneBody } from "@/utils/actions/calendar.validation";
import { updateMeetingBriefsMinutesBeforeBody } from "@/utils/actions/meeting-briefs.validation";
import {
  draftCleanupDaysSchema,
  saveAboutBody,
  saveSignatureBody,
  saveWritingStyleBody,
} from "@/utils/actions/user.validation";
import {
  createBookingLink,
  deleteBookingLink,
  updateBookingAvailability,
  updateBookingLink,
  updateDefaultAvailability,
} from "@/utils/booking/manage";
import { fetchEnabledCalendarEventsInWindow } from "@/utils/calendar/fetch-events-in-window";
import { respondToCalendarInvitation } from "@/utils/calendar/invitations/service";
import {
  saveDigestSchedule,
  toggleDigest,
  updateDigestItems,
} from "@/utils/digest/settings";
import { createEmailProvider } from "@/utils/email/provider";
import { resolveMcpEmailAccount } from "@/utils/mcp/account-selection";
import { mcpAccountSelectorShape } from "@/utils/mcp/email-tools";
import {
  accountSelector,
  mailboxDestructiveAnnotations,
  mailboxReadAnnotations,
  type McpToolContext,
  optionalString,
  readOnlyAnnotations,
  settingsDestructiveAnnotations,
  settingsWriteAnnotations,
} from "@/utils/mcp/tools/context";
import {
  INSTANT_INTRO_MAX_LENGTH,
  normalizeInstantIntroText,
  resolveInstantIntroText,
} from "@/utils/instant-intro/instant-intro";
import prisma from "@/utils/prisma";
import { createCanonicalTimeOfDay } from "@/utils/schedule";

// Assistant settings, digest, calendar, booking links, meeting briefs and the
// assistant's chat history. Each change goes through the same helper or the
// same validation the settings pages use.

export const assistantToolsInstructions =
  "get_assistant_settings, get_digest_settings, list_calendars, list_booking_links and get_meeting_brief_settings read the assistant's setup; their update_ and create_ partners change it.";

const MAX_UPCOMING_EVENTS = 20;
const MAX_CHAT_MESSAGES = 50;
const TIME_OF_DAY = /^([01]\d|2[0-3]):([0-5]\d)$/;

const timeOfDayShape = z
  .string()
  .regex(TIME_OF_DAY)
  .describe("Time of day as HH:MM, 24-hour, in the account's timezone.");
const windowsShape = z
  .array(
    z.object({
      weekday: z.number().int().min(0).max(6).describe("0 is Sunday."),
      startMinutes: z
        .number()
        .int()
        .min(0)
        .max(24 * 60 - 1)
        .describe("Minutes after midnight, e.g. 540 for 09:00."),
      endMinutes: z
        .number()
        .int()
        .min(1)
        .max(24 * 60)
        .describe("Minutes after midnight, after startMinutes."),
    }),
  )
  .min(1)
  .describe(
    "The whole weekly availability, replacing what is there. Windows on the same day must not overlap.",
  );

const updateAssistantSettingsShape = {
  ...mcpAccountSelectorShape,
  about: saveAboutBody.shape.about
    .optional()
    .describe("What the assistant should know about the user and their work."),
  writingStyle: saveWritingStyleBody.shape.writingStyle
    .optional()
    .describe("How AI drafts should sound."),
  signature: saveSignatureBody.shape.signature
    .optional()
    .describe("Signature the assistant adds to AI drafts."),
  timezone: z
    .string()
    .optional()
    .describe("IANA timezone, e.g. Europe/Berlin."),
  calendarBookingLink: z
    .string()
    .optional()
    .describe(
      "External booking link the assistant offers in drafts. Empty string clears it.",
    ),
  draftReplyConfidence: z
    .nativeEnum(DraftReplyConfidence)
    .optional()
    .describe(
      "Which mail gets AI reply drafts: ALL_EMAILS, STANDARD, or HIGH_CONFIDENCE only.",
    ),
  multiRuleSelectionEnabled: z
    .boolean()
    .optional()
    .describe("Let one email match more than one rule."),
  draftCleanupDays: draftCleanupDaysSchema
    .nullable()
    .optional()
    .describe(
      "Delete unused AI drafts after this many days. null turns cleanup off.",
    ),
  instantIntroText: z
    .string()
    .trim()
    .max(INSTANT_INTRO_MAX_LENGTH)
    .nullable()
    .optional()
    .describe(
      'The Instant Intro line the composer puts above a reply when Cmd+Shift+I moves the introducer to Bcc. Variables: {first_name}, {last_name}, {full_name}, {email} of the introducers. Empty or null goes back to the default, "Thanks {first_name} (moved to bcc)".',
    ),
};

// Each entry is a rule lookup and maybe a write, all started together.
const MAX_DIGEST_RULES = 100;

const updateDigestSettingsShape = {
  ...mcpAccountSelectorShape,
  enabled: z
    .boolean()
    .optional()
    .describe(
      "true turns the digest on (daily at timeOfDay, or 09:00), false turns it off and drops the schedule.",
    ),
  timeOfDay: timeOfDayShape
    .optional()
    .describe(
      "HH:MM, 24-hour. Sets the time when turning the digest on, or with a full schedule.",
    ),
  intervalDays: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .describe(
      "Schedule: send every N days. Give the four schedule fields together.",
    ),
  daysOfWeek: z
    .number()
    .int()
    .min(0)
    .max(127)
    .nullable()
    .optional()
    .describe(
      "Schedule: weekday bitmask, Sunday 64, Monday 32, Tuesday 16, Wednesday 8, Thursday 4, Friday 2, Saturday 1; 127 is every day.",
    ),
  occurrences: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .describe("Schedule: digests per interval, usually 1."),
  rules: z
    .array(z.object({ ruleId: z.string().min(1), digest: z.boolean() }))
    .max(MAX_DIGEST_RULES)
    .optional()
    .describe(
      "Rules whose matching mail goes into the digest (digest: true) or not.",
    ),
};

export function registerAssistantTools({
  server,
  userId,
  logger,
  runTool,
}: McpToolContext) {
  const resolve = (args: Record<string, unknown>) =>
    resolveMcpEmailAccount({ userId, ...accountSelector(args) });

  server.registerTool(
    "get_assistant_settings",
    {
      title: "Get assistant settings",
      description:
        "Read what the AI assistant knows and how it drafts for one mailbox: about the user, writing style, draft signature, timezone, booking link, which mail gets AI drafts, multi-rule matching, draft cleanup days, and the Instant Intro line (instantIntroText) the composer puts above a reply when Cmd+Shift+I moves the introducer to Bcc.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...readOnlyAnnotations, title: "Get assistant settings" },
    },
    runTool("get_assistant_settings", "mcp:read", async (args) => {
      const emailAccount = await resolve(args);
      const settings = await prisma.emailAccount.findUnique({
        where: { id: emailAccount.id },
        select: {
          about: true,
          writingStyle: true,
          signature: true,
          timezone: true,
          calendarBookingLink: true,
          draftReplyConfidence: true,
          multiRuleSelectionEnabled: true,
          draftCleanupDays: true,
          instantIntroText: true,
        },
      });
      return {
        emailAccount,
        settings: settings && {
          ...settings,
          instantIntroText: resolveInstantIntroText(settings.instantIntroText),
        },
      };
    }),
  );

  server.registerTool(
    "update_assistant_settings",
    {
      title: "Update assistant settings",
      description:
        "Change how the AI assistant works for one mailbox. Only the fields given change. Text fields replace the stored text, so read get_assistant_settings first to extend rather than overwrite.",
      inputSchema: updateAssistantSettingsShape,
      annotations: {
        ...settingsWriteAnnotations,
        title: "Update assistant settings",
      },
    },
    runTool("update_assistant_settings", "mcp:write", async (args) => {
      const emailAccount = await resolve(args);
      const input = z.object(updateAssistantSettingsShape).parse(args);
      const data = {
        about: input.about,
        writingStyle: input.writingStyle,
        signature: input.signature,
        timezone:
          input.timezone === undefined
            ? undefined
            : updateTimezoneBody.parse({ timezone: input.timezone }).timezone,
        calendarBookingLink:
          input.calendarBookingLink === undefined
            ? undefined
            : parseBookingUrl(input.calendarBookingLink),
        draftReplyConfidence: input.draftReplyConfidence,
        multiRuleSelectionEnabled: input.multiRuleSelectionEnabled,
        draftCleanupDays: input.draftCleanupDays,
        instantIntroText:
          input.instantIntroText === undefined
            ? undefined
            : normalizeInstantIntroText(input.instantIntroText),
      };
      const changed = Object.keys(data).filter(
        (key) => data[key as keyof typeof data] !== undefined,
      );
      if (!changed.length) throw new Error("Give at least one setting.");
      await prisma.emailAccount.update({
        where: { id: emailAccount.id },
        data,
      });
      return { emailAccount, updated: changed };
    }),
  );

  server.registerTool(
    "get_digest_settings",
    {
      title: "Get digest settings",
      description:
        "Read the email digest for one mailbox: whether it is on, its schedule (null when off), and which rules feed it.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...readOnlyAnnotations, title: "Get digest settings" },
    },
    runTool("get_digest_settings", "mcp:read", async (args) => {
      const emailAccount = await resolve(args);
      const [schedule, rules] = await Promise.all([
        prisma.schedule.findUnique({
          where: { emailAccountId: emailAccount.id },
          select: {
            intervalDays: true,
            occurrences: true,
            daysOfWeek: true,
            timeOfDay: true,
            nextOccurrenceAt: true,
          },
        }),
        prisma.rule.findMany({
          where: { emailAccountId: emailAccount.id },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            name: true,
            actions: { select: { type: true } },
          },
        }),
      ]);
      return {
        emailAccount,
        enabled: Boolean(schedule),
        schedule: schedule && {
          ...schedule,
          timeOfDay: formatTimeOfDay(schedule.timeOfDay),
          nextOccurrenceAt: schedule.nextOccurrenceAt?.toISOString() ?? null,
        },
        rules: rules.map((rule) => ({
          ruleId: rule.id,
          name: rule.name,
          digest: rule.actions.some(
            (action) => action.type === ActionType.DIGEST,
          ),
        })),
      };
    }),
  );

  server.registerTool(
    "update_digest_settings",
    {
      title: "Update digest settings",
      description:
        "Turn the email digest on or off, set its schedule, and choose which rules feed it, for one mailbox. Fields left out stay as they are. Requires a plan that includes digests when turning it on or adding rules.",
      inputSchema: updateDigestSettingsShape,
      annotations: {
        ...settingsWriteAnnotations,
        title: "Update digest settings",
      },
    },
    runTool("update_digest_settings", "mcp:write", async (args) => {
      const emailAccount = await resolve(args);
      const input = z.object(updateDigestSettingsShape).parse(args);
      const scheduleFields = [
        input.intervalDays,
        input.daysOfWeek,
        input.occurrences,
      ];
      const hasSchedule = scheduleFields.some((value) => value !== undefined);
      if (
        hasSchedule &&
        (scheduleFields.some((value) => value === undefined) ||
          !input.timeOfDay)
      )
        throw new Error(
          "Give intervalDays, daysOfWeek, occurrences and timeOfDay together to set a schedule.",
        );
      if (input.enabled === false && (hasSchedule || input.rules?.length))
        throw new Error("Turning the digest off takes no other fields.");
      if (input.enabled === undefined && !hasSchedule && !input.rules?.length)
        throw new Error("Give enabled, a schedule, or rules.");

      const timeOfDay = input.timeOfDay
        ? parseTimeOfDay(input.timeOfDay)
        : undefined;
      const scope = { emailAccountId: emailAccount.id, userId };
      if (input.enabled !== undefined)
        await toggleDigest({
          ...scope,
          enabled: input.enabled,
          timeOfDay: hasSchedule ? undefined : timeOfDay,
        });
      const schedule =
        hasSchedule && timeOfDay
          ? await saveDigestSchedule({
              ...scope,
              input: {
                intervalDays: input.intervalDays ?? null,
                daysOfWeek: input.daysOfWeek ?? null,
                occurrences: input.occurrences ?? null,
                timeOfDay,
              },
            })
          : undefined;
      if (input.rules?.length)
        await updateDigestItems({
          ...scope,
          logger,
          ruleDigestPreferences: Object.fromEntries(
            input.rules.map((rule) => [rule.ruleId, rule.digest]),
          ),
        });
      return {
        emailAccount,
        ...(input.enabled !== undefined && { enabled: input.enabled }),
        ...(schedule && { nextOccurrenceAt: schedule.nextOccurrenceAt }),
        ...(input.rules?.length && { rulesChanged: input.rules.length }),
      };
    }),
  );

  server.registerTool(
    "list_calendars",
    {
      title: "List calendars",
      description:
        "List the calendar connections of one mailbox and each calendar with whether the assistant uses it (isEnabled), plus the account timezone.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...readOnlyAnnotations, title: "List calendars" },
    },
    runTool("list_calendars", "mcp:read", async (args) => {
      const emailAccount = await resolve(args);
      const account = await prisma.emailAccount.findUnique({
        where: { id: emailAccount.id },
        select: {
          timezone: true,
          calendarConnections: {
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              email: true,
              provider: true,
              isConnected: true,
              calendars: {
                orderBy: { name: "asc" },
                select: {
                  id: true,
                  name: true,
                  primary: true,
                  isEnabled: true,
                  timezone: true,
                },
              },
            },
          },
        },
      });
      return {
        emailAccount,
        timezone: account?.timezone ?? null,
        connections: account?.calendarConnections ?? [],
      };
    }),
  );

  server.registerTool(
    "toggle_calendar",
    {
      title: "Toggle calendar",
      description:
        "Choose whether the assistant reads one calendar (from list_calendars) for availability, meeting briefs and booking.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        calendarId: z
          .string()
          .min(1)
          .describe("Calendar id from list_calendars."),
        isEnabled: z.boolean(),
      },
      annotations: { ...settingsWriteAnnotations, title: "Toggle calendar" },
    },
    runTool("toggle_calendar", "mcp:write", async (args) => {
      const emailAccount = await resolve(args);
      const result = await prisma.calendar.updateMany({
        where: {
          id: String(args.calendarId),
          connection: { emailAccountId: emailAccount.id },
        },
        data: { isEnabled: args.isEnabled === true },
      });
      if (result.count === 0) throw new Error("Calendar not found.");
      return {
        emailAccount,
        calendarId: String(args.calendarId),
        isEnabled: args.isEnabled === true,
      };
    }),
  );

  server.registerTool(
    "list_upcoming_events",
    {
      title: "List upcoming events",
      description:
        "List upcoming events, soonest first, from now or from timeMin. Reads every calendar switched on in Inbox Zero (list_calendars, isEnabled) across all connected calendar accounts, and names each event's calendar. complete is false when a calendar could not be read or hit maxResults. calendarsEnabled is false when no calendar is switched on, so an empty list says nothing about the user's time.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        timeMin: z
          .string()
          .datetime()
          .optional()
          .describe("ISO start, default now."),
        timeMax: z.string().datetime().optional().describe("ISO end."),
        maxResults: z
          .number()
          .int()
          .min(1)
          .max(MAX_UPCOMING_EVENTS)
          .optional()
          .describe(
            `Per calendar, default 10, at most ${MAX_UPCOMING_EVENTS}.`,
          ),
      },
      annotations: { ...mailboxReadAnnotations, title: "List upcoming events" },
    },
    runTool("list_upcoming_events", "mcp:read", async (args) => {
      const emailAccount = await resolve(args);
      const timeMin = optionalString(args.timeMin);
      const timeMax = optionalString(args.timeMax);
      const { events, complete, calendarsEnabled } =
        await fetchEnabledCalendarEventsInWindow({
          emailAccountId: emailAccount.id,
          timeMin: timeMin ? new Date(timeMin) : new Date(),
          timeMax: timeMax ? new Date(timeMax) : undefined,
          maxResultsPerCalendar:
            typeof args.maxResults === "number" ? args.maxResults : 10,
          logger,
        });
      return {
        emailAccount,
        complete,
        calendarsEnabled,
        events: events.map((event) => ({
          ...event,
          startTime: event.startTime.toISOString(),
          endTime: event.endTime.toISOString(),
        })),
      };
    }),
  );

  // It reads the invitation from the mailbox and may email the organiser.
  if (env.MCP_MAILBOX_TOOLS_ENABLED) {
    server.registerTool(
      "respond_to_calendar_invitation",
      {
        title: "Respond to calendar invitation",
        description:
          "Accept, decline or mark tentative a calendar invitation received by email. Updates the connected calendar when the event is there, otherwise emails a calendar reply to the organiser at once, so it needs the mcp:send permission. The organiser sees the answer, so use it only when the user asked to answer this invitation.",
        inputSchema: {
          ...mcpAccountSelectorShape,
          messageId: z
            .string()
            .min(1)
            .describe("Message ID of the invitation email, from search_inbox."),
          response: z.enum(["accepted", "declined", "tentative"]),
        },
        annotations: {
          ...mailboxDestructiveAnnotations,
          title: "Respond to calendar invitation",
        },
      },
      runTool("respond_to_calendar_invitation", "mcp:send", async (args) => {
        const emailAccount = await resolve(args);
        const response = z
          .enum(["accepted", "declined", "tentative"])
          .parse(args.response);
        const emailProvider = await createEmailProvider({
          emailAccountId: emailAccount.id,
          provider: emailAccount.provider,
          logger,
        });
        const result = await respondToCalendarInvitation({
          emailAccountId: emailAccount.id,
          email: emailAccount.email,
          emailProvider,
          messageId: String(args.messageId),
          response,
          logger,
        });
        return { emailAccount, ...result };
      }),
    );
  }

  server.registerTool(
    "list_booking_links",
    {
      title: "List booking links",
      description:
        "List the mailbox's public booking links with their weekly availability, and the default availability that also limits AI-suggested meeting times.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...readOnlyAnnotations, title: "List booking links" },
    },
    runTool("list_booking_links", "mcp:read", async (args) => {
      const emailAccount = await resolve(args);
      const windowSelect = {
        orderBy: [
          { weekday: "asc" as const },
          { startMinutes: "asc" as const },
        ],
        select: { weekday: true, startMinutes: true, endMinutes: true },
      };
      const [account, defaultSchedule] = await Promise.all([
        prisma.emailAccount.findUnique({
          where: { id: emailAccount.id },
          select: {
            timezone: true,
            bookingLinks: {
              orderBy: { createdAt: "desc" },
              select: {
                id: true,
                slug: true,
                title: true,
                description: true,
                isActive: true,
                durationMinutes: true,
                locationType: true,
                locationValue: true,
                minimumNoticeMinutes: true,
                maxDaysAhead: true,
                destinationCalendarId: true,
                availabilitySchedule: { select: { windows: windowSelect } },
              },
            },
          },
        }),
        prisma.availabilitySchedule.findFirst({
          where: { emailAccountId: emailAccount.id, isDefault: true },
          orderBy: { createdAt: "asc" },
          select: { windows: windowSelect },
        }),
      ]);
      return {
        emailAccount,
        timezone: account?.timezone ?? null,
        bookingLinks: (account?.bookingLinks ?? []).map(
          ({ availabilitySchedule, ...link }) => ({
            ...link,
            windows: availabilitySchedule.windows,
          }),
        ),
        defaultAvailability: defaultSchedule?.windows ?? null,
      };
    }),
  );

  server.registerTool(
    "create_booking_link",
    {
      title: "Create booking link",
      description:
        "Create the mailbox's public booking page, where others book time on its calendar. One link per mailbox; needs a connected calendar. Uses the default availability.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        title: z.string().describe("Page title, e.g. 30 minute call."),
        slug: z
          .string()
          .describe(
            "URL slug: lowercase letters, digits and hyphens, 3 to 64.",
          ),
        description: z.string().optional(),
        durationMinutes: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Default 30."),
        videoEnabled: z
          .boolean()
          .optional()
          .describe("Add the calendar's video call link, default true."),
        destinationCalendarId: z
          .string()
          .optional()
          .describe("Calendar from list_calendars; default the primary one."),
      },
      annotations: {
        ...settingsWriteAnnotations,
        title: "Create booking link",
      },
    },
    runTool("create_booking_link", "mcp:write", async (args) => {
      const emailAccount = await resolve(args);
      const input = createBookingLinkBody.parse(withoutAccount(args));
      const created = await createBookingLink({
        emailAccountId: emailAccount.id,
        input,
      });
      return { emailAccount, ...created, slug: input.slug };
    }),
  );

  server.registerTool(
    "update_booking_link",
    {
      title: "Update booking link",
      description:
        "Change a booking link from list_booking_links: title, slug, description, active, duration, location, notice, days ahead, destination calendar. Fields left out stay.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string().describe("Booking link id."),
        title: z.string().optional(),
        slug: z.string().optional(),
        description: z.string().nullable().optional(),
        isActive: z.boolean().optional(),
        durationMinutes: z.number().int().positive().optional(),
        locationType: z
          .string()
          .optional()
          .describe("A locationType value as returned by list_booking_links."),
        locationValue: z.string().nullable().optional(),
        minimumNoticeMinutes: z.number().int().nonnegative().optional(),
        maxDaysAhead: z.number().int().positive().optional(),
        destinationCalendarId: z.string().nullable().optional(),
      },
      annotations: {
        ...settingsWriteAnnotations,
        title: "Update booking link",
      },
    },
    runTool("update_booking_link", "mcp:write", async (args) => {
      const emailAccount = await resolve(args);
      const input = updateBookingLinkActionBody.parse(withoutAccount(args));
      await updateBookingLink({ emailAccountId: emailAccount.id, input });
      return { emailAccount, id: input.id, updated: true };
    }),
  );

  server.registerTool(
    "delete_booking_link",
    {
      title: "Delete booking link",
      description:
        "Delete a booking link. Its public page stops working at once; existing bookings stay in the calendar. It cannot be restored.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        id: z.string().describe("Booking link id from list_booking_links."),
      },
      annotations: {
        ...settingsDestructiveAnnotations,
        title: "Delete booking link",
      },
    },
    runTool("delete_booking_link", "mcp:write", async (args) => {
      const emailAccount = await resolve(args);
      await deleteBookingLink({
        emailAccountId: emailAccount.id,
        id: String(args.id),
      });
      return { emailAccount, id: String(args.id), deleted: true };
    }),
  );

  server.registerTool(
    "update_availability",
    {
      title: "Update availability",
      description:
        "Replace weekly availability. With bookingLinkId it sets that booking link's hours and minimum notice; without it sets the default hours, which also limit AI-suggested meeting times.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        windows: windowsShape,
        bookingLinkId: z.string().optional(),
        minimumNoticeMinutes: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Booking link only: required with bookingLinkId."),
      },
      annotations: {
        ...settingsWriteAnnotations,
        title: "Update availability",
      },
    },
    runTool("update_availability", "mcp:write", async (args) => {
      const emailAccount = await resolve(args);
      const bookingLinkId = optionalString(args.bookingLinkId);
      if (bookingLinkId) {
        const input = updateBookingAvailabilityBody.parse({
          bookingLinkId,
          minimumNoticeMinutes: args.minimumNoticeMinutes,
          windows: args.windows,
        });
        await updateBookingAvailability({
          emailAccountId: emailAccount.id,
          input,
        });
      } else {
        const input = updateDefaultAvailabilityBody.parse({
          windows: args.windows,
        });
        await updateDefaultAvailability({
          emailAccountId: emailAccount.id,
          input,
        });
      }
      return {
        emailAccount,
        scope: bookingLinkId ? "booking_link" : "default",
        updated: true,
      };
    }),
  );

  server.registerTool(
    "get_meeting_brief_settings",
    {
      title: "Get meeting brief settings",
      description:
        "Read whether the assistant sends a briefing before meetings with external guests, and how many minutes before.",
      inputSchema: mcpAccountSelectorShape,
      annotations: {
        ...readOnlyAnnotations,
        title: "Get meeting brief settings",
      },
    },
    runTool("get_meeting_brief_settings", "mcp:read", async (args) => {
      const emailAccount = await resolve(args);
      const settings = await prisma.emailAccount.findUnique({
        where: { id: emailAccount.id },
        select: {
          meetingBriefingsEnabled: true,
          meetingBriefingsMinutesBefore: true,
          meetingBriefsSendEmail: true,
        },
      });
      return {
        emailAccount,
        enabled: settings?.meetingBriefingsEnabled ?? false,
        minutesBefore: settings?.meetingBriefingsMinutesBefore ?? null,
        sendEmail: settings?.meetingBriefsSendEmail ?? true,
      };
    }),
  );

  server.registerTool(
    "update_meeting_brief_settings",
    {
      title: "Update meeting brief settings",
      description:
        "Turn meeting briefs on or off and set how many minutes before a meeting they arrive (1 to 2880). Fields left out stay.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        enabled: z.boolean().optional(),
        minutesBefore: z.number().int().min(1).max(2880).optional(),
      },
      annotations: {
        ...settingsWriteAnnotations,
        title: "Update meeting brief settings",
      },
    },
    runTool("update_meeting_brief_settings", "mcp:write", async (args) => {
      const emailAccount = await resolve(args);
      const enabled =
        typeof args.enabled === "boolean" ? args.enabled : undefined;
      const minutesBefore =
        args.minutesBefore === undefined
          ? undefined
          : updateMeetingBriefsMinutesBeforeBody.parse({
              minutesBefore: args.minutesBefore,
            }).minutesBefore;
      if (enabled === undefined && minutesBefore === undefined)
        throw new Error("Give enabled, minutesBefore, or both.");
      await prisma.emailAccount.update({
        where: { id: emailAccount.id },
        data: {
          meetingBriefingsEnabled: enabled,
          meetingBriefingsMinutesBefore: minutesBefore,
        },
      });
      return {
        emailAccount,
        ...(enabled !== undefined && { enabled }),
        ...(minutesBefore !== undefined && { minutesBefore }),
      };
    }),
  );

  server.registerTool(
    "list_assistant_chats",
    {
      title: "List assistant chats",
      description:
        "List the conversations the user had with Inbox Zero's own assistant in the app for one mailbox, newest first.",
      inputSchema: mcpAccountSelectorShape,
      annotations: { ...readOnlyAnnotations, title: "List assistant chats" },
    },
    runTool("list_assistant_chats", "mcp:read", async (args) => {
      const emailAccount = await resolve(args);
      const chats = await prisma.chat.findMany({
        where: { emailAccountId: emailAccount.id, deletedAt: null },
        orderBy: { updatedAt: "desc" },
        take: 50,
        select: { id: true, name: true, createdAt: true, updatedAt: true },
      });
      return {
        emailAccount,
        chats: chats.map((chat) => ({
          ...chat,
          createdAt: chat.createdAt.toISOString(),
          updatedAt: chat.updatedAt.toISOString(),
        })),
      };
    }),
  );

  server.registerTool(
    "read_assistant_chat",
    {
      title: "Read assistant chat",
      description: `Read the text of one assistant chat from list_assistant_chats, the last ${MAX_CHAT_MESSAGES} messages. Tool steps show by name only.`,
      inputSchema: {
        ...mcpAccountSelectorShape,
        chatId: z.string().min(1),
      },
      annotations: { ...readOnlyAnnotations, title: "Read assistant chat" },
    },
    runTool("read_assistant_chat", "mcp:read", async (args) => {
      const emailAccount = await resolve(args);
      const chat = await prisma.chat.findFirst({
        where: {
          id: String(args.chatId),
          emailAccountId: emailAccount.id,
          deletedAt: null,
        },
        select: {
          id: true,
          name: true,
          messages: {
            orderBy: { createdAt: "desc" },
            take: MAX_CHAT_MESSAGES,
            select: { role: true, parts: true, createdAt: true },
          },
        },
      });
      if (!chat) throw new Error("Chat not found for the selected mailbox.");
      return {
        emailAccount,
        id: chat.id,
        name: chat.name,
        messages: chat.messages.reverse().map((message) => ({
          role: message.role,
          createdAt: message.createdAt.toISOString(),
          ...summarizeParts(message.parts),
        })),
      };
    }),
  );
}

function withoutAccount(args: Record<string, unknown>) {
  const { emailAccountId: _id, emailAddress: _address, ...rest } = args;
  return rest;
}

function parseBookingUrl(value: string) {
  if (!value.trim()) return null;
  return z.string().url("Must be a valid URL").parse(value.trim());
}

function parseTimeOfDay(value: string) {
  const match = TIME_OF_DAY.exec(value);
  if (!match) throw new Error("timeOfDay must be HH:MM.");
  return createCanonicalTimeOfDay(Number(match[1]), Number(match[2]));
}

function formatTimeOfDay(value: Date | null) {
  if (!value) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(value.getHours())}:${pad(value.getMinutes())}`;
}

function summarizeParts(parts: unknown) {
  const list = Array.isArray(parts) ? parts : [];
  const text = list
    .filter(
      (part): part is { type: "text"; text: string } =>
        part?.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text)
    .join("\n");
  const tools = list
    .map((part) => (typeof part?.type === "string" ? part.type : ""))
    .filter((type) => type.startsWith("tool-"))
    .map((type) => type.slice("tool-".length));
  return { text, ...(tools.length && { tools }) };
}

import { TZDate } from "@date-fns/tz";
import { z } from "zod";
import { env } from "@/env";
import { ActionType, DraftReplyConfidence } from "@/generated/prisma/enums";
import {
  createBookingLinkBody,
  updateBookingAvailabilityBody,
  updateBookingLinkActionBody,
  updateDefaultAvailabilityBody,
} from "@/utils/actions/booking.validation";
import { updateTimezoneBody } from "@/utils/actions/calendar.validation";
import { updateMeetingBriefsMinutesBeforeBody } from "@/utils/actions/meeting-briefs.validation";
import { saveDigestScheduleBody } from "@/utils/actions/settings.validation";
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
import {
  calendarConnectionProviderSelect,
  createCalendarEventProvider,
} from "@/utils/calendar/event-provider";
import { respondToCalendarInvitation } from "@/utils/calendar/invitations/service";
import {
  moveDigestTimeOfDay,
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
import { assertCanUseDigests } from "@/utils/premium/server";
import prisma from "@/utils/prisma";
import { createCanonicalTimeOfDay } from "@/utils/schedule";

// Assistant settings, digest, calendar, booking links, meeting briefs and the
// assistant's chat history. Each change goes through the same helper or the
// same validation the settings pages use.

export const assistantToolsInstructions =
  "get_assistant_settings, get_digest_settings, list_calendars, list_booking_links and get_meeting_brief_settings read the assistant's setup; their update_ and create_ partners change it.";

const MAX_UPCOMING_EVENTS = 20;
// Outlook's calendar view needs an end, so every calendar gets the same one.
const DEFAULT_EVENT_WINDOW_DAYS = 30;
const DEFAULT_DIGEST_TIME = "09:00";
const MAX_CHAT_MESSAGES = 50;
const TIME_OF_DAY = /^([01]\d|2[0-3]):([0-5]\d)$/;

const timeOfDayShape = z
  .string()
  .regex(TIME_OF_DAY)
  .describe(
    "Time of day as HH:MM, 24-hour, in the account's timezone (get_assistant_settings), or the server's when none is set.",
  );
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
      "HH:MM, 24-hour, in the account's timezone. With a full schedule it is that schedule's time; alone it sets the time of a digest that is on, or with enabled true the time of one being turned on.",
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
  occurrences: saveDigestScheduleBody.shape.occurrences
    .optional()
    .describe(
      "Schedule: digests per interval, usually 1. At most one a day on evenly spaced days, so it must divide intervalDays, and 1 for a weekday schedule.",
    ),
  rules: z
    .array(z.object({ ruleId: z.string().min(1), digest: z.boolean() }))
    .max(MAX_DIGEST_RULES)
    .optional()
    .describe(
      "Rules whose matching mail goes into the digest (digest: true) or not. The result says per rule whether it was added, removed, unchanged, skipped (not this mailbox's, or managed by its organization) or failed (not saved; the other changes in the request are kept, so retry only that rule).",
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
        "Read what the AI assistant knows and how it drafts for one mailbox: about the user, writing style, draft signature, timezone, booking link, which mail gets AI drafts, multi-rule matching and draft cleanup days.",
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
        },
      });
      return { emailAccount, settings };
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
      const [timezone, schedule, rules] = await Promise.all([
        accountTimezone(emailAccount.id),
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
          timeOfDay: formatTimeOfDay(schedule.timeOfDay, timezone),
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
        "Turn the email digest on or off, set its schedule, and choose which rules feed it, for one mailbox. Fields left out stay as they are. Turning it on also adds the newsletter rule to it; a digest already on keeps its rules. A request that is refused changes nothing. Requires a plan that includes digests when turning it on or adding rules.",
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
      if (hasSchedule && !input.intervalDays && !input.daysOfWeek)
        throw new Error("Choose days of the week or an interval in days.");
      if (
        input.enabled === false &&
        (hasSchedule || input.rules?.length || input.timeOfDay)
      )
        throw new Error("Turning the digest off takes no other fields.");
      if (
        input.enabled === undefined &&
        !hasSchedule &&
        !input.timeOfDay &&
        !input.rules?.length
      )
        throw new Error("Give enabled, a schedule, timeOfDay, or rules.");

      const scope = { emailAccountId: emailAccount.id, userId };
      if (input.enabled === false) {
        await toggleDigest({ ...scope, enabled: false });
        return { emailAccount, enabled: false };
      }

      // Everything is checked before the first write, so a refused request
      // leaves the digest as it was.
      const [current, timezone] = await Promise.all([
        prisma.schedule.findUnique({
          where: { emailAccountId: emailAccount.id },
          select: { id: true },
        }),
        accountTimezone(emailAccount.id),
      ]);
      if (
        !current &&
        input.enabled !== true &&
        (hasSchedule || input.timeOfDay)
      )
        throw new Error(
          "The digest is off. Add enabled true to turn it on with this schedule.",
        );
      const timeOfDay = input.timeOfDay
        ? parseTimeOfDay(input.timeOfDay, timezone)
        : undefined;
      const scheduleInput =
        hasSchedule && timeOfDay
          ? {
              intervalDays: input.intervalDays ?? null,
              daysOfWeek: input.daysOfWeek ?? null,
              occurrences: input.occurrences ?? null,
              timeOfDay,
            }
          : undefined;
      // The plan is checked once here as well: the schedule and the rules are
      // saved apart, so a refusal at the rules would come after the schedule
      // had changed.
      if (
        input.enabled === true ||
        scheduleInput ||
        timeOfDay ||
        input.rules?.some((rule) => rule.digest)
      )
        await assertCanUseDigests(userId);

      let schedule: { nextOccurrenceAt?: string | null } | undefined;
      if (!current) {
        // Only a digest being switched on gets the default newsletter rule;
        // the schedule and that rule are saved together.
        // The default time is the account's 09:00, like an explicit time.
        if (input.enabled === true)
          schedule = await toggleDigest({
            ...scope,
            enabled: true,
            timeOfDay: scheduleInput
              ? undefined
              : (timeOfDay ?? parseTimeOfDay(DEFAULT_DIGEST_TIME, timezone)),
            schedule: scheduleInput,
          });
      } else if (scheduleInput) {
        // Only an explicit enabled true may bring back a digest turned off
        // since the read above.
        schedule = await saveDigestSchedule({
          ...scope,
          input: scheduleInput,
          ...(input.enabled !== true && { expectedScheduleId: current.id }),
        });
      } else if (timeOfDay) {
        // A time alone keeps the pattern and the day of the next digest.
        schedule = await moveDigestTimeOfDay({
          ...scope,
          timeOfDay,
          expectedScheduleId: current.id,
        });
      }
      const rules = input.rules?.length
        ? await updateDigestItems({
            ...scope,
            logger,
            ruleDigestPreferences: Object.fromEntries(
              input.rules.map((rule) => [rule.ruleId, rule.digest]),
            ),
          })
        : undefined;
      return {
        emailAccount,
        ...(input.enabled !== undefined && { enabled: input.enabled }),
        ...(schedule && { nextOccurrenceAt: schedule.nextOccurrenceAt }),
        ...(rules && { rules: rules.rules }),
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

  // Events, the invitation answer and assistant chats show or send personal
  // content beyond settings, so they come only with the mailbox tools, which
  // the consent screen describes. The invitation answer reads the
  // invitation from the mailbox and may email the organiser.
  if (env.MCP_MAILBOX_TOOLS_ENABLED) {
    server.registerTool(
      "list_upcoming_events",
      {
        title: "List upcoming events",
        description: `List upcoming events, soonest first, from every calendar switched on in Inbox Zero (list_calendars), between timeMin (default now) and timeMax (default ${DEFAULT_EVENT_WINDOW_DAYS} days after timeMin). Each event names its calendar; calendars that could not be read are listed in failedCalendars, with disconnected true for one whose connection was lost.`,
        inputSchema: {
          ...mcpAccountSelectorShape,
          timeMin: z
            .string()
            .datetime()
            .optional()
            .describe("ISO start, default now."),
          timeMax: z
            .string()
            .datetime()
            .optional()
            .describe(
              `ISO end, default ${DEFAULT_EVENT_WINDOW_DAYS} days after the start.`,
            ),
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
        annotations: {
          ...mailboxReadAnnotations,
          title: "List upcoming events",
        },
      },
      runTool("list_upcoming_events", "mcp:read", async (args) => {
        const emailAccount = await resolve(args);
        const timeMin = optionalString(args.timeMin)
          ? new Date(String(args.timeMin))
          : new Date();
        const timeMax = optionalString(args.timeMax)
          ? new Date(String(args.timeMax))
          : new Date(
              timeMin.getTime() + DEFAULT_EVENT_WINDOW_DAYS * 24 * 60 * 60_000,
            );
        // Providers refuse such a window, which would read as a calendar
        // that needs reconnecting. Google drops milliseconds, so the window
        // must hold a whole second.
        if (
          Math.floor(timeMax.getTime() / 1000) <=
          Math.floor(timeMin.getTime() / 1000)
        )
          throw new Error("timeMax must be later than timeMin.");
        // A calendar whose connection was lost stays switched on, so it is
        // reported as failed rather than left out without a word.
        const enabledCalendars = await prisma.calendar.findMany({
          where: {
            isEnabled: true,
            connection: { emailAccountId: emailAccount.id },
          },
          orderBy: { name: "asc" },
          select: {
            calendarId: true,
            name: true,
            connection: {
              select: {
                ...calendarConnectionProviderSelect,
                isConnected: true,
              },
            },
          },
        });
        const calendars = enabledCalendars.filter(
          ({ connection }) => connection.isConnected && connection.refreshToken,
        );
        const disconnectedCalendars = enabledCalendars.filter(
          (calendar) => !calendars.includes(calendar),
        );
        const maxResults =
          typeof args.maxResults === "number" ? args.maxResults : 10;
        const providers = new Map<
          string,
          ReturnType<typeof createCalendarEventProvider>
        >();
        // One calendar that cannot be read must not hide the others.
        const results = await Promise.allSettled(
          calendars.map(async (calendar) => {
            const { connection } = calendar;
            const provider =
              providers.get(connection.id) ??
              createCalendarEventProvider({
                connection,
                emailAccountId: emailAccount.id,
                logger,
              });
            providers.set(connection.id, provider);
            const events = await provider.fetchEvents({
              calendarId: calendar.calendarId,
              timeMin,
              timeMax,
              maxResults,
            });
            return events.map((event) => ({
              ...event,
              calendar: calendar.name,
            }));
          }),
        );
        const failedCalendars = [
          ...calendars
            .filter((_, index) => results[index].status === "rejected")
            .map((calendar) => ({
              calendarId: calendar.calendarId,
              name: calendar.name,
            })),
          ...disconnectedCalendars.map((calendar) => ({
            calendarId: calendar.calendarId,
            name: calendar.name,
            disconnected: true,
          })),
        ];
        if (
          enabledCalendars.length &&
          failedCalendars.length === enabledCalendars.length
        )
          throw new Error(
            "None of the mailbox's calendars could be read. Reconnect them in the calendar settings.",
          );
        return {
          emailAccount,
          timeMin: timeMin.toISOString(),
          timeMax: timeMax.toISOString(),
          events: results
            .flatMap((result) =>
              result.status === "fulfilled" ? result.value : [],
            )
            .sort((a, b) => a.startTime.getTime() - b.startTime.getTime())
            .map((event) => ({
              ...event,
              startTime: event.startTime.toISOString(),
              endTime: event.endTime.toISOString(),
            })),
          ...(failedCalendars.length && { failedCalendars }),
        };
      }),
    );

    server.registerTool(
      "respond_to_calendar_invitation",
      {
        title: "Respond to calendar invitation",
        description:
          "Accept, decline or mark tentative a calendar invitation received by email. Updates the connected calendar when the event is there, otherwise emails a calendar reply to the organiser at once, so it needs the mcp:send permission. The organiser sees the answer, so use it only when the user asked to answer this invitation. When the invitation names an organiser other than the email's sender, the call is refused with that address until the user confirms it and it is passed as organizer.",
        inputSchema: {
          ...mcpAccountSelectorShape,
          messageId: z
            .string()
            .min(1)
            .describe("Message ID of the invitation email, from search_inbox."),
          response: z.enum(["accepted", "declined", "tentative"]),
          organizer: z
            .string()
            .trim()
            .email()
            .optional()
            .describe(
              "The organiser's address, confirmed by the user. Needed only when an earlier call was refused because the organiser differs from the sender.",
            ),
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
          confirmOrganizer: { organizer: optionalString(args.organizer) },
        });
        return { emailAccount, ...result };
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
        "Create the mailbox's public booking page, live at once, where anyone with the link books time on its calendar; each booking adds an event that invites the guest from that calendar. Create one only when the user asked for it. One link per mailbox; needs a connected calendar. Uses the default availability.",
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
        "Change a booking link from list_booking_links: title, slug, description, isActive (false takes its public page offline and keeps its bookings, true puts it live again), duration, location, notice, days ahead, destination calendar. Fields left out stay.",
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
        "Delete a booking link and its booking records; the events in the calendar stay. Its public page stops working at once, and it cannot be restored. Refused while the link has upcoming bookings, whose guests could then no longer cancel or reschedule: to stop new bookings, set isActive false with update_booking_link instead.",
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
        keepUpcomingBookings: true,
      });
      return { emailAccount, id: String(args.id), deleted: true };
    }),
  );

  server.registerTool(
    "update_availability",
    {
      title: "Update availability",
      description:
        "Replace weekly availability. Without bookingLinkId it sets the default hours, which also limit AI-suggested meeting times. With bookingLinkId it sets that booking link's hours and minimum notice; a link created with create_booking_link uses the default hours, so setting its hours changes the default hours too.",
      inputSchema: {
        ...mcpAccountSelectorShape,
        windows: windowsShape,
        bookingLinkId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Booking link id from list_booking_links."),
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
      const bookingLinkId = optionalString(args.bookingLinkId)?.trim();
      // Without a link the default hours would change and the notice be
      // dropped, so an incomplete request is refused before any write.
      if (args.bookingLinkId !== undefined && !bookingLinkId)
        throw new Error("bookingLinkId is empty.");
      if (!bookingLinkId && args.minimumNoticeMinutes !== undefined)
        throw new Error(
          "minimumNoticeMinutes applies to a booking link: give its bookingLinkId too.",
        );
      const emailAccount = await resolve(args);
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
}

function withoutAccount(args: Record<string, unknown>) {
  const { emailAccountId: _id, emailAddress: _address, ...rest } = args;
  return rest;
}

function parseBookingUrl(value: string) {
  if (!value.trim()) return null;
  return z.string().url("Must be a valid URL").parse(value.trim());
}

async function accountTimezone(emailAccountId: string) {
  const account = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: { timezone: true },
  });
  return account?.timezone ?? null;
}

// The scheduler reads a stored time with the server's clock, and the settings
// page stores the instant of the chosen time on 1 January 1970 in the
// browser's timezone. A time given in the account's timezone is stored the
// same way, so both reach the scheduler alike.
function parseTimeOfDay(value: string, timezone: string | null) {
  const match = TIME_OF_DAY.exec(value);
  if (!match) throw new Error("timeOfDay must be HH:MM.");
  const [hours, minutes] = [Number(match[1]), Number(match[2])];
  if (!timezone) return createCanonicalTimeOfDay(hours, minutes);
  return new Date(new TZDate(1970, 0, 1, hours, minutes, timezone).getTime());
}

function formatTimeOfDay(value: Date | null, timezone: string | null) {
  if (!value) return null;
  const time = timezone ? new TZDate(value.getTime(), timezone) : value;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(time.getHours())}:${pad(time.getMinutes())}`;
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

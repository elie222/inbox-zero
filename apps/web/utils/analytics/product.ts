export const PRODUCT_ANALYTICS_EVENTS = {
  pageViewed: "app_page_viewed",
  navigationClicked: "app_navigation_clicked",
  pageAction: "app_page_action",
} as const;

/**
 * `$pageview` and `app_page_viewed` fire when the path or query changes, but
 * not for thread selection or search text; see `getPageViewSearch`. Every
 * event's URLs drop those params too; see `stripUntrackedUrlParams`.
 *
 * Mail app usage and speed. Properties are only ids, counts, enums and
 * durations: never subjects, senders, search text or content.
 *
 * Super properties on every event (registered at PostHog init):
 * - `client`: "desktop" (Electron shell) | "web".
 * - `desktop_version`: desktop app version, desktop only, parsed from the
 *   Electron user agent.
 * - `mail_engine_transport`: "desktop-ipc" | "browser" | "unavailable".
 *
 * `mail_action`: a mail command run from the keyboard or the command palette.
 * Clicks are covered by autocapture.
 * - `action`: shortcut id from `lib/shortcuts/registry.ts` (e.g. "archive",
 *   "reply", "snooze") or command palette command id (e.g. "mail-archive",
 *   "nav-inbox", "rule-<ruleId>").
 * - `source`: "shortcut" | "palette".
 * - `shortcut`: the registry key combo that fired, e.g. "e", "mod+k", "g>a".
 *   Shortcuts only.
 *
 * `mail_composer_lost`: the editor being typed in was taken away without the
 * composer being sent, discarded, closed or popped out, so keys typed next
 * reach the page's shortcuts instead of the draft.
 * - `trigger`: "remount" (the whole composer unmounted while focused and the
 *   same draft came back within 10 seconds) | "keypress" (its editor was
 *   removed and a key then landed on the page).
 * - `draft_mode`: "reply" | "forward" | "new".
 * - `remount_ms`: remount only; how long the draft was gone.
 *
 * `mail_navigation_summary`: list navigation shortcuts (J/K, arrows, extend
 * selection) are counted rather than sent per press. Flushed every 5 minutes
 * and when the page is hidden, only when a count is non-zero.
 * - `<shortcutId>_count` per shortcut pressed: `next_count`, `previous_count`,
 *   `extendSelectionDown_count`, `extendSelectionUp_count`.
 * - `total_count`: sum of the counts.
 *
 * `mail_performance_summary`: real-user speed, sent by a random 5% of page
 * loads (`sample_rate`) from the first mail visit onwards. Flushed every 5
 * minutes and when the page is hidden, only when there is data. Each metric
 * has `<metric>_count`, `_p50_ms`, `_p75_ms`, `_p95_ms` and `_max_ms`:
 * - `input_event`: keydown/pointerdown/click event duration (input to next
 *   paint), for events of at least 40ms.
 * - `long_task`: main-thread tasks over 50ms, plus
 *   `long_task_total_blocking_ms` (sum of the time past 50ms).
 * - `thread_switch`: from the open thread changing (J/K, arrows, Enter,
 *   click) to the reader showing it.
 *
 * `desktop_health_summary`: desktop app health, sent by each desktop window
 * about 2 minutes after load and then hourly. Covers the time since the
 * previous summary from any window (`interval_ms`), so windows never count
 * the same stretch twice. Duration metrics have `<metric>_count`, `_p50_ms`,
 * `_p95_ms` and `_max_ms`, and are left out when there were no samples:
 * - `main_loop_delay`: Electron main-process event-loop delay. High values
 *   mean window input and IPC were blocked.
 * - `engine_loop_delay`: the same for the local mail engine process.
 * - `sqlite_read` / `sqlite_write`: mail database transactions, timed from
 *   the call so reads include time queued behind writes.
 * - `mail_command`: archive, star, send and other mail commands, from the
 *   request until the local engine has accepted it and refreshed the open
 *   views, which is when the email changes on screen.
 * - `engine_running`, `engine_restarts` (engine crashes recovered from since
 *   the app started), `mailbox_bytes` (local database size) and
 *   `desktop_version`.
 *
 * Mail sync freshness, read when the summary is sent and left out by desktop
 * builds that don't report it or while the mail engine isn't running. Counts
 * sum over every local account; ages are in ms at send time:
 * - `mail_accounts`, plus `mail_accounts_offline` and
 *   `mail_accounts_blocked_auth` (needs reconnecting) by connection state.
 * - `mail_inbox_newest_age_min_ms` / `_max_ms`: time since the newest stored
 *   inbox message was received, freshest and stalest account. The best lag
 *   signal for an active mailbox; quiet mailboxes are naturally high. Left
 *   out when no inbox mail is stored.
 * - `mail_stream_caught_up_age_max_ms`: longest any regularly checked
 *   provider change stream (low-priority folders are skipped) has gone
 *   without finishing a round with nothing left to read,
 *   counted from engine start if it hasn't yet. Normally under a few minutes.
 *   Left out before the engine has synced any account since it started.
 * - `mail_paused_stream_caught_up_age_max_ms` measures time since the last
 *   catch-up across currently paused streams, including low-priority folders.
 *   It uses engine start until the first catch-up and is omitted without data.
 * - `mail_streams`, `mail_streams_behind` (paging through a change backlog)
 *   and `mail_streams_paused` (waiting for a retry or folder probe).
 */
export const MAIL_ANALYTICS_EVENTS = {
  action: "mail_action",
  composerLost: "mail_composer_lost",
  desktopHealthSummary: "desktop_health_summary",
  navigationSummary: "mail_navigation_summary",
  performanceSummary: "mail_performance_summary",
} as const;

export const PRODUCT_ANALYTICS_ACTIONS = {
  chat: {
    attachButtonClicked: "chat_attach_button_clicked",
    attachmentsAdded: "chat_attachments_added",
    generationStopped: "chat_generation_stopped",
    messageSubmitted: "chat_message_submitted",
    queuedMessageSentNow: "chat_queued_message_sent_now",
    suggestionClicked: "chat_suggestion_clicked",
    voiceDictationStarted: "chat_voice_dictation_started",
    voiceLiveStarted: "chat_voice_live_started",
  },
  navigation: {
    tabSelected: "tab_selected",
  },
  channels: {
    channelConnectStarted: "channel_connect_started",
    channelDisconnected: "channel_disconnected",
    channelLinkCodeCreated: "channel_link_code_created",
    featureRouteToggled: "feature_route_toggled",
    ruleChannelModeChanged: "rule_channel_mode_changed",
    ruleChannelToggled: "rule_channel_toggled",
  },
  calendars: {
    bookingLinkSaved: "calendar_booking_link_saved",
    bookingLinkSaveStarted: "calendar_booking_link_save_started",
    connectFailed: "calendar_connect_failed",
    connectStarted: "calendar_connect_started",
    connectStartFailed: "calendar_connect_start_failed",
    timezoneSaved: "calendar_timezone_saved",
    timezoneSaveStarted: "calendar_timezone_save_started",
  },
  timezone: {
    autoSet: "timezone_auto_set",
    promptAccepted: "timezone_prompt_accepted",
    promptDismissed: "timezone_prompt_dismissed",
    promptShown: "timezone_prompt_shown",
  },
  meetingBriefs: {
    emailDeliverySaved: "meeting_briefs_email_delivery_saved",
    emailDeliveryToggled: "meeting_briefs_email_delivery_toggled",
    enabledSaved: "meeting_briefs_enabled_saved",
    enableStarted: "meeting_briefs_enable_started",
    toggled: "meeting_briefs_toggled",
  },
  meetingRecorder: {
    disabled: "meeting_recorder_disabled",
    enabled: "meeting_recorder_enabled",
    enableStarted: "meeting_recorder_enable_started",
    followUpDraftOpened: "meeting_recorder_follow_up_draft_opened",
    joinOverrideToggled: "meeting_recorder_join_override_toggled",
    meetingOpened: "meeting_recorder_meeting_opened",
    settingChanged: "meeting_recorder_setting_changed",
  },
  bulkUnsubscribe: {
    bulkCompleted: "bulk_unsubscribe_completed",
    bulkStarted: "bulk_unsubscribe_started",
    senderCompleted: "unsubscribe_sender_completed",
    senderFailed: "unsubscribe_sender_failed",
    senderStarted: "unsubscribe_sender_started",
  },
  bulkArchive: {
    actionChanged: "bulk_archive_action_changed",
    categorizationCompleted: "bulk_archive_categorization_completed",
    setupDialogToggled: "bulk_archive_setup_dialog_toggled",
  },
  autoFile: {
    enabled: "auto_file_enabled",
    enableFailed: "auto_file_enable_failed",
    enableStarted: "auto_file_enable_started",
    folderRemoved: "auto_file_folder_removed",
    folderSelected: "auto_file_folder_selected",
    previewFailed: "auto_file_preview_failed",
    previewFeedbackSubmitted: "auto_file_preview_feedback_submitted",
    previewItemFailed: "auto_file_preview_item_failed",
    previewItemFiled: "auto_file_preview_item_filed",
    previewItemMoved: "auto_file_preview_item_moved",
    previewItemSkipped: "auto_file_preview_item_skipped",
    previewCompleted: "auto_file_preview_completed",
    previewStarted: "auto_file_preview_started",
    promptSaveFailed: "auto_file_prompt_save_failed",
    promptSaved: "auto_file_prompt_saved",
  },
  integrations: {
    connected: "integration_connected",
    connectFailed: "integration_connect_failed",
    connectionPending: "integration_connection_pending",
    connectStarted: "integration_connect_started",
    disconnected: "integration_disconnected",
    disconnectStarted: "integration_disconnect_started",
    toggled: "integration_toggled",
    toolsExpanded: "integration_tools_expanded",
    toolToggled: "integration_tool_toggled",
  },
  analytics: {
    dateRangeChanged: "analytics_date_range_changed",
    groupingChanged: "analytics_grouping_changed",
  },
  video: {
    completed: "video_completed",
    dismissed: "video_dismissed",
    opened: "video_opened",
    progress: "video_progress",
    started: "video_started",
    viewed: "video_viewed",
  },
  deepClean: {
    started: "deep_clean_started",
  },
} as const;

export const APP_PAGES = {
  mail: { label: "Mail", area: "mail" },
  shared_conversations: { label: "Shared with me", area: "mail" },
  shared_activity: { label: "Activity", area: "mail" },
  assistant_chat: { label: "Chat", area: "manage" },
  automation: { label: "Assistant", area: "manage" },
  channels: { label: "Channels", area: "manage" },
  meetings: { label: "Meetings", area: "manage" },
  bulk_unsubscribe: { label: "Bulk Unsubscribe", area: "cleanup" },
  bulk_archive: { label: "Bulk Archive", area: "cleanup" },
  analytics: { label: "Analytics", area: "cleanup" },
  deep_clean: { label: "Deep Clean", area: "cleanup" },
  meeting_briefs: { label: "Meeting Briefs", area: "more" },
  attachments: { label: "Attachments", area: "more" },
  calendars: { label: "Calendars", area: "more" },
  integrations: { label: "Integrations", area: "more" },
} as const;

export type AppPage = keyof typeof APP_PAGES;
export type ProductAnalyticsAction = StringLeaf<
  typeof PRODUCT_ANALYTICS_ACTIONS
>;

const APP_ROUTE_SEGMENTS: Array<{ segment: string; page: AppPage }> = [
  { segment: "mail", page: "mail" },
  { segment: "compose", page: "mail" },
  // Before "shared", which also appears in /shared/activity.
  { segment: "activity", page: "shared_activity" },
  { segment: "shared", page: "shared_conversations" },
  { segment: "assistant", page: "assistant_chat" },
  { segment: "automation", page: "automation" },
  { segment: "channels", page: "channels" },
  { segment: "meetings", page: "meetings" },
  { segment: "bulk-unsubscribe", page: "bulk_unsubscribe" },
  { segment: "bulk-archive", page: "bulk_archive" },
  { segment: "quick-bulk-archive", page: "bulk_archive" },
  { segment: "stats", page: "analytics" },
  { segment: "clean", page: "deep_clean" },
  { segment: "briefs", page: "meeting_briefs" },
  { segment: "drive", page: "attachments" },
  { segment: "calendars", page: "calendars" },
  { segment: "integrations", page: "integrations" },
];

const UNTRACKED_PAGE_VIEW_PARAMS = [
  "thread-id",
  "thread-account-id",
  "side-panel-thread-id",
  "not-cold",
  "q",
];

const NAV_ITEM_PAGES: Record<string, AppPage> = {
  Inbox: "mail",
  Drafts: "mail",
  Sent: "mail",
  Archived: "mail",
  Personal: "mail",
  Social: "mail",
  Updates: "mail",
  Forums: "mail",
  Promotions: "mail",
  Chat: "assistant_chat",
  Team: "shared_conversations",
  Assistant: "automation",
  Channels: "channels",
  Meetings: "meetings",
  "Bulk Unsubscribe": "bulk_unsubscribe",
  "Bulk Archive": "bulk_archive",
  Analytics: "analytics",
  "Deep Clean": "deep_clean",
  "Meeting Briefs": "meeting_briefs",
  Attachments: "attachments",
  Calendars: "calendars",
  Integrations: "integrations",
};

export function getAppPageFromPathname(
  pathname: string | null | undefined,
): AppPage | null {
  if (!pathname) return null;

  const segments = pathname.split("/").filter(Boolean);
  const route = APP_ROUTE_SEGMENTS.find(({ segment }) =>
    segments.includes(segment),
  );

  return route?.page ?? null;
}

export function getAppPageFromNavItem({
  name,
  href,
}: {
  name: string;
  href: string;
}): AppPage | null {
  if (NAV_ITEM_PAGES[name]) return NAV_ITEM_PAGES[name];

  const hrefPath = href.startsWith("?") ? null : href.split("?")[0];
  return getAppPageFromPathname(hrefPath);
}

export function getAppPageProperties(page: AppPage | null) {
  if (!page) return {};

  const config = APP_PAGES[page];
  return {
    app_page: page,
    app_page_label: config.label,
    app_area: config.area,
  };
}

export function getAppPageViewProperties({
  pathname,
  searchParams,
}: {
  pathname: string | null | undefined;
  searchParams?: Pick<URLSearchParams, "get"> | null;
}) {
  const page = getAppPageFromPathname(pathname);
  if (!page) return null;

  const tab = searchParams?.get("tab") || undefined;
  const mailType = searchParams?.get("type") || undefined;

  return {
    ...getAppPageProperties(page),
    route: pathname,
    ...(tab ? { tab } : {}),
    ...(mailType ? { mail_type: mailType } : {}),
  };
}

/**
 * The query string a page view is keyed on. Opening a thread or moving with
 * J/K rewrites the thread params, which is not a new page, and ids and search
 * text don't belong in analytics URLs.
 */
const URL_PROPERTY_KEYS = [
  "$current_url",
  "$referrer",
  "$initial_current_url",
  "$initial_referrer",
];

/**
 * PostHog attaches the page URL to every event, including autocapture, so
 * thread ids and search text in the query would otherwise reach it.
 */
export function stripUntrackedUrlParams<
  T extends {
    properties?: Record<string, unknown>;
    $set?: Record<string, unknown>;
    $set_once?: Record<string, unknown>;
  } | null,
>(event: T): T {
  if (!event) return event;
  for (const bag of [event.properties, event.$set, event.$set_once]) {
    if (!bag) continue;
    for (const key of URL_PROPERTY_KEYS) {
      const value = bag[key];
      if (typeof value === "string") bag[key] = withoutUntrackedParams(value);
    }
  }
  return event;
}

export function getPageViewSearch(
  searchParams: Pick<URLSearchParams, "toString"> | null | undefined,
): string {
  const params = new URLSearchParams(searchParams?.toString());
  for (const param of UNTRACKED_PAGE_VIEW_PARAMS) params.delete(param);
  return params.toString();
}

type StringLeaf<T> = T extends string
  ? T
  : T extends Record<string, unknown>
    ? StringLeaf<T[keyof T]>
    : never;

function withoutUntrackedParams(value: string) {
  try {
    const url = new URL(value);
    for (const param of UNTRACKED_PAGE_VIEW_PARAMS)
      url.searchParams.delete(param);
    return url.toString();
  } catch {
    return value;
  }
}

import path from "node:path";
import {
  expect,
  type APIRequestContext,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { Client } from "pg";
import { getEmailAccountId } from "../account-test-helpers";
import { playwrightMailProvider } from "../mail-provider";
import { capturePlaywrightCheckpoint } from "../playwright-evidence";
import { test } from "../playwright-test";
import {
  conversationWithSubject,
  openMail,
  readLatestMailMutation,
  toggleMailLayout,
} from "./mail-test-helpers";

import {
  createSecondEmailAccount,
  deleteSecondEmailAccount,
} from "./account-test-helpers";

const commandModifier = process.platform === "darwin" ? "Meta" : "Control";
const SIDE_PANEL_ARCHIVE_MESSAGE_ID = "msg_playwright_archive";
const SIDE_PANEL_ARCHIVE_SUBJECT = "Archive Action Message";
const SIDE_PANEL_ARCHIVE_THREAD_ID = "thr_playwright_archive";
const openExternalLabel =
  playwrightMailProvider === "microsoft" ? "Open in Outlook" : "Open in Gmail";
const SEEDED_THREAD_IDS = [
  "thr_playwright_1",
  "thr_playwright_2",
  "thr_playwright_3",
];
let emailAccountIdForCleanup: string | undefined;

test.afterEach(async ({ request }) => {
  if (emailAccountIdForCleanup) {
    const emailAccountId = emailAccountIdForCleanup;
    emailAccountIdForCleanup = undefined;
    try {
      await restoreActiveSnoozes(request, emailAccountId);
    } finally {
      await request.post(
        `/api/threads/${SIDE_PANEL_ARCHIVE_THREAD_ID}/unarchive`,
        { headers: { "X-Email-Account-ID": emailAccountId } },
      );
    }
  }
});

test("Command K archives the open side-panel conversation through the durable outbox", async ({
  page,
}) => {
  const emailAccountId = await getEmailAccountId(page);
  emailAccountIdForCleanup = emailAccountId;
  await stubMailboxSync(page, emailAccountId);
  await page.request.post(
    `/api/threads/${SIDE_PANEL_ARCHIVE_THREAD_ID}/unarchive`,
    { headers: { "X-Email-Account-ID": emailAccountId } },
  );

  await page.goto(
    `/${emailAccountId}/mail?side-panel-thread-id=${SIDE_PANEL_ARCHIVE_THREAD_ID}`,
  );
  const sidePanel = page
    .getByRole("dialog")
    .filter({ hasText: SIDE_PANEL_ARCHIVE_SUBJECT });
  await expect(sidePanel).toBeVisible({ timeout: 60_000 });
  const archivedConversation = page
    .locator('[role="listbox"][aria-label="Conversations"] [role="option"]')
    .filter({ hasText: SIDE_PANEL_ARCHIVE_SUBJECT });
  await expect(archivedConversation).toHaveCount(1, { timeout: 60_000 });
  await page.keyboard.press(`${commandModifier}+KeyK`);
  // Palette rows render label, description and shortcut, so the accessible
  // name is not just the label. Match the label element instead.
  const archiveCommand = page
    .getByRole("option")
    .filter({ has: page.getByText("Mark done", { exact: true }) });
  await expect(archiveCommand).toBeVisible();
  await archiveCommand.click();

  await expect(sidePanel).toBeHidden();
  await expect
    .poll(
      () =>
        readLatestMailMutation(page, {
          emailAccountId,
          kind: "archive",
          threadId: SIDE_PANEL_ARCHIVE_THREAD_ID,
        }),
      { timeout: 60_000 },
    )
    .toMatchObject({ status: "succeeded" });
  await expect(archivedConversation).toHaveCount(0);
});

test("Command K acts on highlighted and selected conversations", async ({
  page,
}, testInfo) => {
  const emailAccountId = await getEmailAccountId(page);
  emailAccountIdForCleanup = emailAccountId;

  await restoreActiveSnoozes(page.request, emailAccountId);

  await page.goto(`/${emailAccountId}/mail`);
  const conversations = page.getByRole("listbox", { name: "Conversations" });
  const options = conversations.getByRole("option");
  let initialConversationCount = 0;
  await expect
    .poll(
      async () => {
        const firstCount = await options.count();
        await page.waitForTimeout(250);
        const secondCount = await options.count();
        await page.waitForTimeout(250);
        const thirdCount = await options.count();
        initialConversationCount =
          firstCount === secondCount && secondCount === thirdCount
            ? thirdCount
            : 0;
        return initialConversationCount;
      },
      { timeout: 60_000 },
    )
    .toBeGreaterThanOrEqual(3);
  await ensureReadState(page, conversations, "Alice Example", false);
  await ensureReadState(page, conversations, "Bob Example", true);

  await page.keyboard.press(`${commandModifier}+KeyK`);
  const palette = page.getByRole("dialog");
  await expect(palette).toBeVisible();
  await expect(
    palette.getByRole("option", { name: "Mark done E" }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", { name: "Forward F" }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", { name: "Mark as read" }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", { name: "Remind me H" }),
  ).toBeVisible();
  await expect(palette.getByRole("option", { name: "Label L" })).toBeVisible();
  await expect(palette.getByRole("option", { name: "Move V" })).toBeVisible();
  await expect(
    palette.getByRole("option", { name: "Mark spam !" }),
  ).toBeVisible();
  await expect(palette.getByText("navigate", { exact: true })).toHaveCount(0);
  await expect(palette.getByText("select", { exact: true })).toHaveCount(0);
  await expect(palette.getByText("close", { exact: true })).toHaveCount(0);
  await expect(palette).not.toContainText("Applies to");
  await attachScreenshotForChangedTest(
    testInfo,
    palette,
    "Command palette for highlighted conversation",
  );

  await palette.getByRole("option", { name: "Remind me" }).click();
  await expect(
    palette.getByPlaceholder("When should it return? Try Friday at 3pm"),
  ).toBeFocused();
  await expect(
    palette.getByRole("option", { name: /^In 1 hour/ }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", { name: /^In 3 hours/ }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", { name: /^Tomorrow/ }),
  ).toBeVisible();
  await expect(palette.getByText("Back to commands")).toHaveCount(0);
  await expect(palette.getByText("Mark done", { exact: true })).toHaveCount(0);
  await capturePlaywrightCheckpoint(palette, testInfo, "Snooze preset options");

  const snoozeInput = palette.getByPlaceholder(
    "When should it return? Try Friday at 3pm",
  );
  await snoozeInput.fill("2 hou");
  await expect(
    palette.getByRole("option", { name: "In 2 hours", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await capturePlaywrightCheckpoint(
    palette,
    testInfo,
    "Relative snooze suggestion",
  );

  await snoozeInput.fill("tomorrow at 3pm");
  const naturalLanguageOption = palette.getByRole("option", {
    name: /^Remind me /,
  });
  await expect(naturalLanguageOption).toHaveCount(1);
  await expect(naturalLanguageOption).toBeVisible();
  await expect(naturalLanguageOption).toHaveAttribute("aria-selected", "true");
  await expect(palette.getByRole("option", { name: /^Tomorrow/ })).toHaveCount(
    0,
  );
  await attachScreenshotForChangedTest(
    testInfo,
    palette,
    "Natural-language snooze option",
  );

  await page.keyboard.press("Escape");
  await expect(palette).toBeVisible();
  await expect(
    palette.getByRole("option", { name: "Remind me" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();

  await page.keyboard.press("KeyH");
  await expect(palette).toBeVisible();
  await expect(
    palette.getByPlaceholder("When should it return? Try Friday at 3pm"),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(
    palette.getByRole("option", { name: "Remind me H" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();

  await conversations
    .getByRole("checkbox", { name: "Select conversation with Alice Example" })
    .click();
  await conversations
    .getByRole("checkbox", { name: "Select conversation with Bob Example" })
    .click();

  await page.keyboard.press(`${commandModifier}+KeyK`);
  await expect(
    palette.getByRole("option", { name: "Mark 2 conversations done E" }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", { name: "Mark 2 as read" }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", { name: "Mark 2 as unread" }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", { name: "Remind me about 2 conversations" }),
  ).toBeVisible();

  await palette.getByRole("option", { name: "Mark 2 as read" }).click();
  await expect(palette).toBeHidden();
  await expect
    .poll(
      () =>
        readLatestMailMutation(page, {
          emailAccountId,
          kind: "set_read_state",
          threadId: "thr_playwright_1",
        }),
      { timeout: 60_000 },
    )
    .toMatchObject({ status: "succeeded", payload: { read: true } });
  await conversations
    .getByRole("checkbox", { name: "Select conversation with Alice Example" })
    .click();
  await conversations
    .getByRole("checkbox", { name: "Select conversation with Bob Example" })
    .click();
  await page.keyboard.press(`${commandModifier}+KeyK`);
  await expect(
    palette.getByRole("option", { name: "Mark 2 as unread" }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", { name: "Remind me about 2 conversations" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await capturePlaywrightCheckpoint(page, testInfo, "Selection snooze button");
  await page.getByRole("button", { name: "Snooze", exact: true }).click();
  await palette.getByRole("option", { name: /^Tomorrow/ }).click();
  await expect(options).toHaveCount(initialConversationCount - 2);
  await waitForSnooze(page, emailAccountId, "thr_playwright_1");
  await waitForSnooze(page, emailAccountId, "thr_playwright_2");
});

test("reader Snooze acts on the open thread when a different row is checked", async ({
  page,
}, testInfo) => {
  const [settings, { conversations, emailAccountId }] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/mail/settings" &&
        response.ok(),
    ),
    openMail(page),
  ]);
  emailAccountIdForCleanup = emailAccountId;
  const readerRow = conversationWithSubject(
    page,
    conversations,
    "Second Unread Command Message",
  );
  const otherRow = conversationWithSubject(
    page,
    conversations,
    "Reader Navigation Message",
  );
  await expect(readerRow).toBeVisible({ timeout: 60_000 });
  const emptyReader = page.getByText("Nothing selected", { exact: true });
  const changeLayout = (await settings.json()).layout !== "SPLIT";
  if (changeLayout) await toggleMailLayout(page);
  try {
    await expect(emptyReader).toBeVisible();
    await readerRow.click();
    const actions = page.getByRole("group", { name: "Thread actions" });
    await expect(actions).toBeVisible();
    await otherRow.getByRole("checkbox").click();
    await expect(otherRow.getByRole("checkbox")).toBeChecked();
    await capturePlaywrightCheckpoint(
      page,
      testInfo,
      "Reader with another thread selected",
    );
    const more = actions.getByRole("button", { name: /^More actions/ });
    const readerStar = page
      .getByTestId("thread-reader")
      .getByRole("img", { name: "Starred conversation" });
    // A retry can inherit a completed star from an interrupted run.
    const changes = (await readerStar.isVisible()) ? [false] : [true, false];
    for (const starred of changes) {
      await more.click();
      if (starred) {
        await capturePlaywrightCheckpoint(
          page.getByRole("menu"),
          testInfo,
          "Reader menu with other rows checked",
        );
      }
      await page
        .getByRole("menuitem", {
          name: starred ? "Star" : "Unstar",
          exact: true,
        })
        .click();
      await expect(readerStar).toHaveCount(starred ? 1 : 0);
      await expect(otherRow.getByRole("checkbox")).toBeChecked();
      await expect
        .poll(
          () =>
            readLatestMailMutation(page, {
              emailAccountId,
              kind: "set_starred_state",
              threadId: "thr_playwright_3",
              payload: { starred },
            }),
          { timeout: 60_000 },
        )
        .toMatchObject({ status: "succeeded" });
    }
    await actions.getByRole("button", { name: "Snooze" }).click();
    await page.getByRole("option", { name: /^Tomorrow/ }).click();
    await expect(readerRow).toHaveCount(0);
    await waitForSnooze(page, emailAccountId, "thr_playwright_3");
    await expect(otherRow.getByRole("checkbox")).toBeChecked();
  } finally {
    if (changeLayout) {
      await page.goto(`/${emailAccountId}/mail`);
      await toggleMailLayout(page);
    }
  }
});

test("Command K opens a searchable account list and switches the mailbox", async ({
  page,
}, testInfo) => {
  const { emailAccountId } = await openMail(page);
  const secondAccount = await createSecondEmailAccount(emailAccountId);
  try {
    await page.goto(
      `/${emailAccountId}/mail?accountScope=all&labelId=Label_project&type=label`,
    );
    await page.keyboard.press(`${commandModifier}+KeyK`);
    const palette = page.getByRole("dialog");
    await palette.getByRole("combobox").fill("switch accounts");
    await expect(
      palette.getByRole("option", { name: "Switch accounts", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Enter");
    const search = palette.getByPlaceholder("Search accounts...");
    await expect(search).toHaveValue("");
    await expect(
      palette.getByRole("option", { name: secondAccount.email, exact: true }),
    ).toBeVisible();
    await expect(
      palette.getByRole("option", { name: "Add or manage accounts" }),
    ).toBeVisible();
    await attachScreenshotForChangedTest(
      testInfo,
      palette,
      "command-palette-switch-accounts",
    );
    await page.keyboard.press(`${commandModifier}+KeyK`);
    await expect(palette).toBeHidden();
    await page.keyboard.press(`${commandModifier}+KeyK`);
    await expect(
      palette.getByPlaceholder("Type a command or search..."),
    ).toBeVisible();
    await palette.getByRole("combobox").fill("switch accounts");
    await page.keyboard.press("Enter");
    await search.fill("no-matching-account");
    await expect(palette.getByText("No accounts found.")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(palette).toBeVisible();
    await expect(palette.getByRole("combobox")).toHaveValue("");
    await palette.getByRole("combobox").fill("switch accounts");
    await page.keyboard.press("Enter");
    await palette
      .getByPlaceholder("Search accounts...")
      .fill(secondAccount.name);
    await expect(palette.getByRole("option")).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/${secondAccount.id}/mail$`));
    await expect(
      page.getByRole("button", { name: new RegExp(secondAccount.name) }).last(),
    ).toBeVisible();
    await page.keyboard.press(`${commandModifier}+KeyK`);
    await expect(
      page.getByRole("dialog").getByPlaceholder("Type a command or search..."),
    ).toBeVisible();
    await palette.getByRole("combobox").fill("switch accounts");
    await page.keyboard.press("Enter");
    await page.evaluate(() => {
      document.documentElement.dataset.accountSwitchSentinel = "preserved";
    });
    await palette
      .getByRole("option", { name: secondAccount.email, exact: true })
      .click();
    await expect(palette).toBeHidden();
    await expect(page.locator("html")).toHaveAttribute(
      "data-account-switch-sentinel",
      "preserved",
    );
  } finally {
    try {
      await page.goto(`/${emailAccountId}/mail`);
    } finally {
      await deleteSecondEmailAccount(secondAccount.accountId);
    }
  }
});

test("sender actions are available for a selected list row and match the reader", async ({
  page,
}, testInfo) => {
  const updateErrors: string[] = [];
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      message.text().includes("Maximum update depth exceeded")
    )
      updateErrors.push(message.text());
  });
  await page.route("**/api/user/stats/newsletters?**", (route) =>
    route.fulfill({ json: { newsletters: [], searchedSenderStatus: null } }),
  );
  const { conversations } = await openMail(page);
  const row = conversationWithSubject(
    page,
    conversations,
    "Reader Visual Message",
  );
  await row.getByRole("checkbox").click();
  await page.keyboard.press(`${commandModifier}+KeyK`);
  const palette = page.getByRole("dialog");
  await expect(
    palette.getByRole("option", { name: "Block sender ⇧U" }),
  ).toBeEnabled();
  await expect(
    palette.getByRole("option", { name: "Auto archive future emails ⇧E" }),
  ).toBeEnabled();
  await palette
    .getByRole("option", { name: "Auto archive future emails ⇧E" })
    .scrollIntoViewIfNeeded();
  await attachScreenshotForChangedTest(
    testInfo,
    palette,
    "mail-list-sender-actions",
  );
  await page.keyboard.press("Escape");
  await row.getByRole("checkbox").click();
  await row.click();
  await page.getByRole("button", { name: /^More actions/ }).click();
  const menu = page.getByRole("menu");
  await expect(
    menu.getByRole("menuitem", { name: "Block sender ⇧U" }),
  ).toBeEnabled();
  await expect(
    menu.getByRole("menuitem", { name: "Auto archive future emails ⇧E" }),
  ).toBeEnabled();
  await attachScreenshotForChangedTest(
    testInfo,
    menu,
    "mail-reader-sender-actions",
  );
  expect(updateErrors).toEqual([]);
});

test("the open reader exposes its actions in Command K and forwards with F", async ({
  page,
}, testInfo) => {
  const { conversations } = await openMail(page);
  await conversationWithSubject(
    page,
    conversations,
    "Reader Visual Message",
  ).click();
  await expect(
    page.getByRole("heading", { name: "Reader Visual Message" }),
  ).toBeVisible();

  const actions = page.getByRole("group", { name: "Thread actions" });
  await capturePlaywrightCheckpoint(actions, testInfo, "Reader snooze button");
  await actions.getByRole("button", { name: "Snooze" }).click();
  await expect(
    page.getByPlaceholder("When should it return? Try Friday at 3pm"),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  await page.keyboard.press(`${commandModifier}+KeyK`);
  const palette = page.getByRole("dialog");
  await expect(
    palette.getByRole("option", { name: "Forward F" }),
  ).toBeVisible();
  await expect(palette.getByRole("option", { name: "Label L" })).toBeVisible();
  await expect(palette.getByRole("option", { name: "Move V" })).toBeVisible();
  await expect(
    palette.getByRole("option", { name: "Mark spam !" }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", {
      name: /^(Unsubscribe|Block sender|Sender blocked) ⇧U$/,
    }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", { name: /auto archive/i }),
  ).toBeVisible();
  await expect(
    palette.getByRole("option", { name: `${openExternalLabel} G G` }),
  ).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
  await page.keyboard.press("KeyF");
  await expect(page.getByRole("combobox", { name: "To" })).toBeVisible();
});

test("Command K opens the keyboard shortcuts dialog", async ({ page }) => {
  await openMail(page);
  await page.getByRole("listbox", { name: "Conversations" }).click();

  await page.keyboard.press(`${commandModifier}+KeyK`);
  const palette = page.getByRole("dialog");
  await palette
    .getByPlaceholder("Type a command or search...")
    .fill("shortcuts");
  await palette.getByRole("option", { name: /Keyboard shortcuts/ }).click();

  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Next message", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Mark done", { exact: true })).toBeVisible();
  // "Compose" also heads its group, so match the row that pairs it with C.
  const composeRow = dialog
    .locator("div")
    .filter({ has: page.locator("kbd", { hasText: /^C$/ }) })
    .filter({ has: page.locator("span", { hasText: /^Compose$/ }) })
    .last();
  await expect(composeRow).toBeVisible();
  await expect(dialog.getByText("Send", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  await page.keyboard.press("?");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

async function ensureReadState(
  page: Page,
  conversations: Locator,
  sender: string,
  read: boolean,
) {
  const checkbox = conversations.getByRole("checkbox", {
    name: `Select conversation with ${sender}`,
  });
  await checkbox.click();
  const selectionCount = page.getByText("1 selected", { exact: true });
  await expect(selectionCount).toBeVisible();
  await page.keyboard.press(`${commandModifier}+KeyK`);
  const palette = page.getByRole("dialog");
  const desiredAction = palette.getByRole("option", {
    name: read ? "Mark as read" : "Mark as unread",
  });
  const oppositeAction = palette.getByRole("option", {
    name: read ? "Mark as unread" : "Mark as read",
  });
  await expect(desiredAction.or(oppositeAction)).toBeVisible();

  if (await desiredAction.isVisible()) {
    await desiredAction.click();
    await expect(palette).toBeHidden();
    await expect(selectionCount).toBeHidden();
    return;
  }

  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(selectionCount).toBeHidden();
}

async function attachScreenshotForChangedTest(
  testInfo: TestInfo,
  locator: Locator,
  name: string,
) {
  const testFile = path
    .relative(process.cwd(), testInfo.file)
    .split(path.sep)
    .join("/");
  const changedTestFiles = new Set(
    (process.env.PLAYWRIGHT_CHANGED_TEST_FILES ?? "")
      .split("\n")
      .map((file) => file.trim())
      .filter(Boolean),
  );

  if (!changedTestFiles.has(testFile)) return;

  await capturePlaywrightCheckpoint(locator, testInfo, name);
}

function stubMailboxSync(page: Page, emailAccountId: string) {
  let seededArchiveMessage = false;
  return page.route("**/api/mobile/mailbox-sync", (route) => {
    const internalDate = new Date().toISOString();
    const upsertedMessages = seededArchiveMessage
      ? []
      : [
          {
            date: internalDate,
            headers: {
              date: internalDate,
              from: "Erin Example <erin@example.com>",
              subject: SIDE_PANEL_ARCHIVE_SUBJECT,
              to: "playwright-test@gmail.com",
            },
            historyId: "playwright-command-palette-history",
            id: SIDE_PANEL_ARCHIVE_MESSAGE_ID,
            inline: [],
            internalDate,
            labelIds: ["INBOX"],
            snippet:
              "This conversation is reserved for archive and undo coverage.",
            subject: SIDE_PANEL_ARCHIVE_SUBJECT,
            threadId: SIDE_PANEL_ARCHIVE_THREAD_ID,
          },
        ];
    seededArchiveMessage = true;
    return route.fulfill({
      body: JSON.stringify({
        accountId: emailAccountId,
        cursor: "playwright-command-palette-sync",
        deletedMessageIds: [],
        hasMore: false,
        reset: false,
        upsertedMessages,
      }),
      contentType: "application/json",
      status: 200,
    });
  });
}

// Cleanup can only restore a snooze after the server has recorded it.
async function waitForSnooze(
  page: Page,
  emailAccountId: string,
  threadId: string,
) {
  await expect
    .poll(
      () =>
        readLatestMailMutation(page, {
          emailAccountId,
          kind: "snooze",
          threadId,
        }),
      { timeout: 60_000 },
    )
    .toMatchObject({ status: "succeeded" });
}

async function restoreActiveSnoozes(
  request: APIRequestContext,
  emailAccountId: string,
) {
  const internalApiKey = process.env.INTERNAL_API_KEY;
  if (!internalApiKey) {
    throw new Error("Playwright INTERNAL_API_KEY is not configured");
  }
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const result = await client.query<{ id: string }>(
      `UPDATE "SnoozedThread"
       SET status = 'PENDING', "scheduledFor" = (NOW() AT TIME ZONE 'UTC') - INTERVAL '1 minute'
       WHERE "emailAccountId" = $1
         AND "threadId" = ANY($2)
         AND status IN ('PENDING', 'EXECUTING')
       RETURNING id`,
      [emailAccountId, SEEDED_THREAD_IDS],
    );

    for (const { id } of result.rows) {
      const response = await request.post("/api/snoozed-threads/execute", {
        data: { snoozedThreadId: id },
        headers: {
          "x-api-key": internalApiKey,
        },
      });
      expect(response.ok()).toBeTruthy();
      const restored = await client.query(
        `SELECT status FROM "SnoozedThread" WHERE id = $1`,
        [id],
      );
      expect(restored.rows[0].status).toBe("COMPLETED");
    }
  } finally {
    await client.end();
  }
}

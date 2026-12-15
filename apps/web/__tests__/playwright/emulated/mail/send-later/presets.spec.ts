import { expect, type Page } from "@playwright/test";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import { capturePlaywrightCheckpoint } from "../../playwright-evidence";
import { test } from "../../playwright-test";
import {
  clearWorkflowMailboxDrafts,
  openMail,
  withClient,
} from "../mail-test-helpers";

test.use({ timezoneId: "UTC" });

test("schedules a reply for tomorrow afternoon and cancels it after reload", async ({
  page,
}, testInfo) => {
  // Keep the preset choices distinct and ahead of the server's real clock.
  const friday = new Date();
  friday.setUTCDate(friday.getUTCDate() + 7 + 5 - friday.getUTCDay());
  friday.setUTCHours(10, 15, 0, 0);
  await page.clock.setFixedTime(friday);
  const tomorrow = new Date(friday);
  tomorrow.setUTCDate(friday.getUTCDate() + 1);
  tomorrow.setUTCHours(13, 0);

  const threadId = "thr_playwright_reply";
  const { emailAccountId } = await openMail(page);
  try {
    await page.goto(`/${emailAccountId}/mail?thread-id=${threadId}`);
    await page
      .locator('li[data-thread-message-id="msg_playwright_reply"]')
      .getByRole("button", { name: "Reply", exact: true })
      .click();
    await page
      .getByRole("textbox", { name: "Email message" })
      .fill("Thanks Leslie, Thursday works for me.");
    await page.getByRole("button", { name: "Send later", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Send later" });
    await expect(
      dialog.getByRole("button", { name: /In 1 hour/ }),
    ).toContainText("11:15 AM");
    await expect(
      dialog.getByRole("button", { name: /In 3 hours/ }),
    ).toContainText("1:15 PM");
    await expect(
      dialog.getByRole("button", { name: /Tomorrow morning/ }),
    ).toContainText("8:00 AM");
    await expect(
      dialog.getByRole("button", { name: /Monday morning/ }),
    ).toContainText("8:00 AM");
    const afternoon = dialog.getByRole("button", {
      name: /Tomorrow afternoon/,
    });
    await expect(afternoon).toContainText("1:00 PM");
    await capturePlaywrightCheckpoint(page, testInfo, "send-later-presets");
    await afternoon.click();
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const delivery = page.getByRole("region", {
      name: "Reply delivery status",
    });
    const scheduled = delivery.getByText(/^Scheduled for/);
    await expect(scheduled).toBeVisible();

    const scheduledEmails = await reloadSchedule(
      page,
      emailAccountId,
      threadId,
    );
    expect(scheduledEmails).toMatchObject([
      { status: "PENDING", sendAt: tomorrow.toISOString() },
    ]);
    await expect(scheduled).toContainText("1:00 PM");
    await capturePlaywrightCheckpoint(page, testInfo, "send-later-reloaded");

    const [cancel] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "DELETE" &&
          response
            .url()
            .endsWith(`/api/user/scheduled-emails/${scheduledEmails[0].id}`),
      ),
      delivery.getByRole("button", { name: "Cancel send" }).click(),
    ]);
    expect(cancel.ok()).toBe(true);
    expect(await reloadSchedule(page, emailAccountId, threadId)).toEqual([]);
    await expect(
      page.getByRole("heading", { name: "Reply Workflow Message" }),
    ).toBeVisible();
    await expect(scheduled).toHaveCount(0);
    await capturePlaywrightCheckpoint(page, testInfo, "send-later-cancelled");
  } finally {
    await withClient((client) =>
      client.query(
        'DELETE FROM "ScheduledEmail" WHERE "emailAccountId" = $1 AND "threadId" = $2',
        [emailAccountId, threadId],
      ),
    );
    await clearWorkflowMailboxDrafts(page);
  }
});

async function reloadSchedule(
  page: Page,
  emailAccountId: string,
  threadId: string,
) {
  await page.reload();
  // A response listener can catch the previous page's revalidation during navigation.
  const response = await page.request.get(
    `/api/user/scheduled-emails?threadId=${threadId}`,
    { headers: { [EMAIL_ACCOUNT_HEADER]: emailAccountId } },
  );
  expect(response.ok()).toBe(true);
  return (await response.json()).scheduledEmails;
}

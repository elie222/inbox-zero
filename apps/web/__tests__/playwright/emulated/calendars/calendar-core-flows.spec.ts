import { expect } from "@playwright/test";
import { test } from "../playwright-test";
import {
  getCalendarTestState,
  openCalendars,
  PLAYWRIGHT_TEST_EMAIL,
  resetCalendarTestState,
  setupCalendarTestState,
} from "./calendar-test-helpers";

test.beforeEach(async () => {
  await setupCalendarTestState();
});

test.afterEach(async () => {
  await resetCalendarTestState();
});

test("changes which Google calendar is used for availability", async ({
  page,
}) => {
  test.setTimeout(360_000);
  await openCalendars(page);

  const calendarSummary = page.getByRole("button", {
    name: "1 of 1 calendars selected for availability",
  });
  await expect(calendarSummary).toBeVisible({ timeout: 60_000 });
  await calendarSummary.click();

  const primaryCalendar = calendarSummary
    .locator("..")
    .getByText(PLAYWRIGHT_TEST_EMAIL, { exact: true });
  await expect(primaryCalendar).toBeVisible();
  const calendarCard = primaryCalendar.locator(
    "xpath=ancestor::div[contains(@class, 'group/card')][1]",
  );
  const availabilitySwitch = calendarCard.getByRole("switch");
  await expect(availabilitySwitch).toBeChecked();
  await availabilitySwitch.click();
  await expect
    .poll(() => getCalendarTestState(), { timeout: 120_000 })
    .toMatchObject({ calendarEnabled: false });

  await openCalendars(page);
  await expect(
    page.getByRole("button", {
      name: "0 of 1 calendars selected for availability",
    }),
  ).toBeVisible({ timeout: 120_000 });
});

test("rolls back availability when the calendar update fails", async ({
  page,
}) => {
  await openCalendars(page);
  const summary = page.getByRole("button", {
    name: "1 of 1 calendars selected for availability",
  });
  await summary.click();
  const toggle = page
    .getByRole("button", { name: /of 1 calendars selected for availability/ })
    .locator("..")
    .getByRole("switch");
  await expect(toggle).toBeChecked();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/calendars*", async (route) => {
    const request = route.request();
    if (
      !request.headers()["next-action"] ||
      !request.postData()?.includes("calendarId")
    )
      return route.continue();
    await pending;
    await route.abort();
  });
  try {
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toBeDisabled();
    await expect(
      page.getByRole("button", {
        name: "0 of 1 calendars selected for availability",
      }),
    ).toBeVisible();
  } finally {
    release();
  }
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeEnabled();
  await expect(summary).toBeVisible();
  await expect(
    page
      .getByText("An error occurred. Please try again.", { exact: true })
      .last(),
  ).toBeVisible();
});

test("refreshes availability when a successful save loses its response", async ({
  page,
}) => {
  await openCalendars(page);
  await page
    .getByRole("button", { name: "1 of 1 calendars selected for availability" })
    .click();
  const toggle = page
    .getByRole("button", { name: /of 1 calendars selected for availability/ })
    .locator("..")
    .getByRole("switch");
  await page.route("**/calendars*", async (route) => {
    const request = route.request();
    if (
      !request.headers()["next-action"] ||
      !request.postData()?.includes("calendarId")
    )
      return route.continue();
    await route.fetch();
    await route.abort();
  });
  await toggle.click();
  await expect(
    page
      .getByText("An error occurred. Please try again.", { exact: true })
      .last(),
  ).toBeVisible();
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  expect(await getCalendarTestState()).toMatchObject({
    calendarEnabled: false,
  });
});

test("persists the booking link and scheduling timezone", async ({ page }) => {
  test.setTimeout(360_000);
  await openCalendars(page);

  const bookingLinkInput = page.getByPlaceholder("https://cal.com/your-link");
  await bookingLinkInput.fill("https://cal.com/playwright-test");
  await bookingLinkInput
    .locator("xpath=ancestor::form")
    .getByRole("button", { name: "Save" })
    .click();
  await expect(
    page.getByText("Booking link updated!", { exact: true }).last(),
  ).toBeVisible({ timeout: 120_000 });
  await expect
    .poll(() => getCalendarTestState(), { timeout: 120_000 })
    .toMatchObject({ bookingLink: "https://cal.com/playwright-test" });

  // CSS locator: the timezone mismatch dialog hides the page from role queries after reload.
  const timezonePicker = page.locator('button[role="combobox"]', {
    hasText: "GMT",
  });
  await timezonePicker.click();
  await page.getByPlaceholder("Search...").fill("Paris");
  await page.getByRole("option", { name: /^Paris \(GMT/ }).click();
  await timezonePicker
    .locator("xpath=../..")
    .getByRole("button", { name: "Save" })
    .click();
  await expect(
    page.getByText("Timezone updated!", { exact: true }).last(),
  ).toBeVisible({ timeout: 120_000 });
  await expect
    .poll(() => getCalendarTestState(), { timeout: 120_000 })
    .toMatchObject({ timezone: "Europe/Paris" });

  await openCalendars(page);
  await expect(bookingLinkInput).toHaveValue(
    "https://cal.com/playwright-test",
    { timeout: 120_000 },
  );
  await expect(timezonePicker).toHaveText(/^Paris \(GMT/, {
    timeout: 120_000,
  });
});

import { expect } from "@playwright/test";
import {
  DESKTOP_MAC_TITLEBAR_HEIGHT,
  DESKTOP_WINDOW_DRAG_CSS,
} from "../../../../../desktop/src/desktop";
import {
  createSecondEmailAccount,
  deleteSecondEmailAccount,
} from "./account-test-helpers";
import { openMail } from "./mail-test-helpers";
import { capturePlaywrightCheckpoint } from "../playwright-evidence";
import { test } from "../playwright-test";

test("adds a thin account row above the desktop toolbar", async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    });
    let lastShownFrom: string | undefined;
    window.addEventListener("inbox-shown", (event) => {
      lastShownFrom = (event as CustomEvent<string>).detail;
    });
    Object.assign(window, {
      inboxZeroDesktop: {
        startAuth: async () => {},
        onResetCombinedInbox: (listener: (splitId: string | null) => void) => {
          const reset = () => listener(null);
          window.addEventListener("reset-combined-inbox", reset);
          return () =>
            window.removeEventListener("reset-combined-inbox", reset);
        },
        onInboxShown: (
          listener: (shown: { fromAccountId?: string }) => void,
        ) => {
          const shown = (event: Event) =>
            listener({ fromAccountId: (event as CustomEvent<string>).detail });
          window.addEventListener("inbox-shown", shown);
          // Like the shell, which repeats the account once the page is ready,
          // so a listener that subscribes after it was shown still hears it.
          if (lastShownFrom) listener({ fromAccountId: lastShownFrom });
          return () => window.removeEventListener("inbox-shown", shown);
        },
      },
    });
  });
  const { emailAccountId, conversations } = await openMail(page);
  await page.addStyleTag({ content: DESKTOP_WINDOW_DRAG_CSS });
  await page.evaluate(() => {
    document.documentElement.dataset.macDesktop = "";
  });
  const accountTabs = page.getByRole("navigation", {
    name: "Accounts",
    exact: true,
  });
  const search = page.getByRole("search");
  const sidebarToggle = page.getByRole("button", { name: "Toggle Sidebar" });
  const back = page.getByRole("button", { name: "Go back", exact: true });
  const forward = page.getByRole("button", { name: "Go forward", exact: true });
  const sidebarResize = page.getByRole("separator", { name: "Resize sidebar" });
  await expect(accountTabs).toHaveCount(0);
  await expect(sidebarResize).toBeVisible();
  await capturePlaywrightCheckpoint(
    page,
    testInfo,
    "single-inbox-sidebar-open",
  );
  await sidebarToggle.click();
  await expect(sidebarResize).toHaveCount(0);
  await expect(forward).toBeVisible();

  await capturePlaywrightCheckpoint(page, testInfo, "single-inbox");
  const titlebarPositions = () =>
    Promise.all(
      [sidebarToggle, back, forward].map((control) => control.boundingBox()),
    );
  const originalTitlebar = await titlebarPositions();
  const originalSearch = await search.boundingBox();
  if (!originalSearch) throw new Error("Expected Search to be visible");
  const secondAccount = await createSecondEmailAccount(emailAccountId);

  try {
    await page.reload();
    await page.addStyleTag({ content: DESKTOP_WINDOW_DRAG_CSS });
    await page.evaluate(() => {
      document.documentElement.dataset.macDesktop = "";
    });
    const primaryTab = accountTabs.getByRole("button", {
      name: /playwright-test\+/i,
    });
    const secondaryTab = accountTabs.getByRole("button", {
      name: secondAccount.email,
      exact: true,
    });
    const allAccountsTab = accountTabs.getByRole("button", {
      name: "All accounts",
      exact: true,
    });
    await expect(allAccountsTab).toHaveText("All");
    await expect(primaryTab).toHaveAttribute("aria-current", "page");
    const tabs = await accountTabs.boundingBox();
    if (!tabs) throw new Error("Expected the account tabs to be visible");
    expect(tabs.height).toBe(DESKTOP_MAC_TITLEBAR_HEIGHT);
    const tab = await primaryTab.boundingBox();
    if (!tab) throw new Error("Expected the selected account to be visible");
    const topGap = tab.y - tabs.y;
    const bottomGap = tabs.y + tabs.height - (tab.y + tab.height);
    expect(Math.abs(topGap - bottomGap)).toBeLessThanOrEqual(1);
    const dragHeight = await page.evaluate(() =>
      Number.parseFloat(
        getComputedStyle(document.documentElement, "::after").height,
      ),
    );
    expect(topGap).toBeGreaterThan(dragHeight);
    await expect.poll(titlebarPositions).toEqual(originalTitlebar);
    await expect
      .poll(async () => {
        const firstTab = await allAccountsTab.boundingBox();
        const lastControl = await forward.boundingBox();
        return firstTab && lastControl
          ? firstTab.x - (lastControl.x + lastControl.width)
          : 0;
      })
      .toBeGreaterThan(0);
    const movedSearch = await search.boundingBox();
    if (!movedSearch) throw new Error("Expected Search below the account tabs");
    expect(movedSearch.y).toBeGreaterThan(tabs.y + tabs.height);
    expect(movedSearch.x).toBeLessThan(originalSearch.x);
    expect(tabs.y).toBe(0);
    await capturePlaywrightCheckpoint(page, testInfo, "account-tabs");

    await sidebarToggle.click();
    await expect(sidebarResize).toBeVisible();
    await expect.poll(titlebarPositions).toEqual(originalTitlebar);
    await capturePlaywrightCheckpoint(
      page,
      testInfo,
      "account-tabs-sidebar-open",
    );
    await sidebarToggle.click();
    await expect(sidebarResize).toHaveCount(0);

    // Older Mac shells provide the traffic-light inset and pin only the toggle.
    const legacyShellOverride = await page.addStyleTag({
      content: `
        :root { --desktop-titlebar-controls-width: initial !important; }
        [data-desktop-mac-history] { display: none !important; }
      `,
    });
    await page.evaluate(() => {
      document.documentElement.removeAttribute("data-mac-desktop");
    });
    await expect(forward).toBeHidden();
    const legacyToggle = await sidebarToggle.boundingBox();
    const legacyFirstTab = await allAccountsTab.boundingBox();
    if (!legacyToggle || !legacyFirstTab)
      throw new Error(
        "Expected the sidebar toggle and first tab in the title bar",
      );
    expect(legacyFirstTab.x).toBeGreaterThan(
      legacyToggle.x + legacyToggle.width,
    );
    await capturePlaywrightCheckpoint(page, testInfo, "legacy-shell-tabs");
    await legacyShellOverride.evaluate((style) => {
      style.remove();
      document.documentElement.dataset.macDesktop = "";
    });

    await conversations.getByRole("option").first().click();
    await expect(page).toHaveURL(/thread-id=/);
    await expect(page.getByTestId("thread-reader")).toBeVisible();
    await expect(accountTabs).toBeVisible();
    await secondaryTab.click();
    await expect(page).toHaveURL(new RegExp(`/${secondAccount.id}/mail$`));
    await expect(secondaryTab).toHaveAttribute("aria-current", "page");

    await allAccountsTab.press("Enter");
    await expect(page).toHaveURL(/accountScope=all/);
    await expect(allAccountsTab).toHaveAttribute("aria-current", "page");
    // The shell reuses an All inbox opened from another account, and tells it
    // which account the user came from.
    await page.evaluate((fromAccountId) => {
      window.dispatchEvent(
        new CustomEvent("inbox-shown", { detail: fromAccountId }),
      );
    }, emailAccountId);
    await page.getByRole("button", { name: /^Compose/ }).click();
    const compose = page.getByRole("dialog", { name: "New Message" });
    const from = compose.getByRole("combobox", { name: "From" });
    await expect(from).toContainText(/playwright-test\+/i);
    // Once the user writes, a later default keeps their sender and text.
    const subject = compose.getByPlaceholder("Subject");
    await subject.fill("Written before the default changed");
    await page.evaluate((fromAccountId) => {
      window.dispatchEvent(
        new CustomEvent("inbox-shown", { detail: fromAccountId }),
      );
    }, secondAccount.id);
    await expect(subject).toHaveValue("Written before the default changed");
    await expect(from).toContainText(/playwright-test\+/i);
    await compose.getByRole("button", { name: "Close compose" }).click();
    await expect(compose).toHaveCount(0);
    // Reopened, the closed draft keeps its sender even after the user came
    // back from another account.
    await page.evaluate((fromAccountId) => {
      window.dispatchEvent(
        new CustomEvent("inbox-shown", { detail: fromAccountId }),
      );
    }, secondAccount.id);
    await page.getByRole("button", { name: /^Compose/ }).click();
    await expect(subject).toHaveValue("Written before the default changed");
    await expect(from).toContainText(/playwright-test\+/i);
    await compose.getByRole("button", { name: "Close compose" }).click();
    await expect(compose).toHaveCount(0);
    // And after a reload, which the shell follows with the account it came from.
    await page.reload();
    await page.addStyleTag({ content: DESKTOP_WINDOW_DRAG_CSS });
    await page.evaluate(() => {
      document.documentElement.dataset.macDesktop = "";
    });
    await expect(allAccountsTab).toHaveAttribute("aria-current", "page");
    await page.evaluate((fromAccountId) => {
      window.dispatchEvent(
        new CustomEvent("inbox-shown", { detail: fromAccountId }),
      );
    }, emailAccountId);
    await page.getByRole("button", { name: /^Compose/ }).click();
    await expect(subject).toHaveValue("Written before the default changed");
    await expect(from).toContainText(/playwright-test\+/i);
    // A default that arrives with the reopened draft on screen keeps it too.
    await page.evaluate((fromAccountId) => {
      window.dispatchEvent(
        new CustomEvent("inbox-shown", { detail: fromAccountId }),
      );
    }, secondAccount.id);
    await expect(subject).toHaveValue("Written before the default changed");
    await expect(from).toContainText(/playwright-test\+/i);
    await compose.getByRole("button", { name: "Close compose" }).click();
    await expect(compose).toHaveCount(0);
    const accountMenu = page
      .getByRole("button", { name: "All accounts", exact: true })
      .and(page.locator('[aria-haspopup="menu"]'));
    await page.evaluate(() => {
      if (window.inboxZeroDesktop)
        window.inboxZeroDesktop.switchInbox = async () => "current";
    });
    const searchInput = page.getByPlaceholder("Search mail");
    await searchInput.fill("An unsubmitted search");
    await accountMenu.click();
    await page.getByRole("menuitem", { name: "All accounts" }).click();
    await expect(searchInput).toHaveValue("");
    await searchInput.fill("A draft in the retained All view");
    await page.evaluate(() => {
      window.dispatchEvent(new Event("reset-combined-inbox"));
    });
    await expect(searchInput).toHaveValue("");
    await page.evaluate(() => {
      if (window.inboxZeroDesktop)
        window.inboxZeroDesktop.switchInbox = undefined;
    });
    await accountMenu.click();
    await page.getByRole("menuitem", { name: /playwright-test\+/i }).click();
    await expect(page).toHaveURL(new RegExp(`/${emailAccountId}/mail$`));
    await expect(primaryTab).toHaveAttribute("aria-current", "page");

    await page.evaluate(() => {
      document.documentElement.classList.replace("light", "dark");
    });
    await page.setViewportSize({ width: 900, height: 720 });
    await expect(
      page.getByRole("button", { name: "Open navigation" }),
    ).toBeVisible();
    await expect(accountTabs).toBeVisible();
    await capturePlaywrightCheckpoint(page, testInfo, "account-tabs-narrow");
  } finally {
    await deleteSecondEmailAccount(secondAccount.accountId);
  }
});

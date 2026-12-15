import { expect, type Locator, type Page } from "@playwright/test";
import { Client } from "pg";
import type { MailSettingsResponse } from "@/app/api/mail/settings/route";
import type { ThreadResponse } from "@/app/api/threads/[id]/route";
import type { ReadComposeDraftResponse } from "@/app/api/user/drafts/route";
import { getEmailAccountId } from "../account-test-helpers";
import { isMicrosoftPlaywright } from "../mail-provider";
import {
  inspectCommandIsActive,
  inspectCommandMatches,
  inspectCommandToMutation,
  type InspectCommand,
} from "@/utils/playwright/mail-inspect-command";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";

// A send goes out once its 30-second undo window closes.
export const UNDO_WINDOW_SEND_TIMEOUT_MS = 60_000;
// A sent reply's row stays hidden until it takes over from its composer.
const VISIBLE_THREAD_MESSAGE =
  'li[data-thread-message-id]:not([aria-hidden="true"])';
const DEFAULT_SPLIT_RULE_ID = "playwright-default-split-rule";
const DEFAULT_SPLIT_ACTION_ID = "playwright-default-split-action";
const DEFAULT_SPLIT_LABEL_ID = "Label_project";

export async function openMail(page: Page) {
  const emailAccountId = await getEmailAccountId(page);
  await page.goto(`/${emailAccountId}/mail`, {
    waitUntil: "domcontentloaded",
  });

  const conversations = page.getByRole("listbox", { name: "Conversations" });
  await expect(conversations).toBeVisible({ timeout: 60_000 });

  return { conversations, emailAccountId };
}

// These specs share an emulator account, while each case starts with fresh
// device storage. Mailbox drafts from earlier cases would be independent drafts.
export async function clearWorkflowMailboxDrafts(page: Page) {
  const emailAccountId = await getEmailAccountId(page);
  const headers = { "X-Email-Account-ID": emailAccountId };
  const response = await page.request.get(
    "/api/threads/thr_playwright_reply?includeDrafts=true",
    { headers },
  );
  expect(response.ok(), await response.text()).toBe(true);
  const { thread }: ThreadResponse = await response.json();
  for (const message of thread.messages) {
    if (!message.labelIds?.includes("DRAFT")) continue;
    const reference = await page.request.get(
      `/api/user/drafts?messageId=${encodeURIComponent(message.id)}`,
      { headers },
    );
    expect(reference.ok(), await reference.text()).toBe(true);
    const { draftId }: ReadComposeDraftResponse = await reference.json();
    const discarded = await page.request.delete(
      `/api/user/drafts/${encodeURIComponent(draftId)}`,
      { headers },
    );
    expect(discarded.ok(), await discarded.text()).toBe(true);
  }
}

export async function expectThreadReaderBody(
  page: Page,
  text: string,
  timeout = 60_000,
) {
  await expect
    .poll(
      async () => {
        if (
          (await page.getByTestId("thread-reader").getByText(text).count()) > 0
        )
          return true;
        const frames = page.locator('iframe[title="Email content preview"]');
        const n = await frames.count();
        for (let i = 0; i < n; i += 1) {
          if ((await frames.nth(i).contentFrame().getByText(text).count()) > 0)
            return true;
        }
        return false;
      },
      { timeout },
    )
    .toBe(true);
}

/**
 * Mailboxes other than the inbox sit behind the collapsed "More" group, which
 * stays open once a view inside it is showing.
 */
export async function openMailboxFromSidebar(page: Page, name: string) {
  const link = page.getByRole("link", { name: new RegExp(`^${name}`) });
  if (!(await link.isVisible())) {
    await page.getByRole("button", { name: "More", exact: true }).click();
  }
  // Clicking a clipped row scrolls the expanding group and moves the target.
  await expect(link).toBeInViewport({ ratio: 1 });
  await link.click();
}

export function conversationWithSubject(
  page: Page,
  conversations: Locator,
  subject: string,
) {
  return conversations
    .getByRole("option")
    .filter({ has: page.getByText(subject, { exact: true }) });
}

export async function waitForComposeOutboxSend(
  page: Page,
  emailAccountId: string,
) {
  await expect
    .poll(
      () =>
        readLatestMailMutation(page, {
          emailAccountId,
          kind: "reply",
          threadId: "compose:new-message",
        }),
      { timeout: UNDO_WINDOW_SEND_TIMEOUT_MS },
    )
    .toMatchObject({ status: "succeeded" });
}

export async function readLatestMailMutation(
  page: Page,
  expected: {
    emailAccountId: string;
    kind: string;
    sender?: string;
    threadId?: string;
    payload?: Record<string, unknown>;
  },
) {
  try {
    const commands = await page.evaluate(async () => {
      const inspect = window.__inboxZeroMailInspect;
      if (!inspect?.read) return;
      const diagnostics = (await inspect.read()) as {
        commands?: InspectCommand[];
      };
      return diagnostics.commands;
    });
    const command = commands
      ?.filter((item) => inspectCommandMatches(item, expected))
      .filter(inspectCommandIsActive)
      .at(-1);
    if (!command) return;
    return inspectCommandToMutation(command);
  } catch (error) {
    if (String(error).includes("Execution context was destroyed")) return;
    throw error;
  }
}

/**
 * Samples the reader on every animation frame while a reply leaves its
 * composer, so a check can see the frames a screenshot would miss.
 */
export async function watchReplyHandoff(page: Page, replyText: string) {
  const rowsBefore = await page.locator(VISIBLE_THREAD_MESSAGE).count();
  await page.evaluate(
    ({ text, selector }) => {
      const frames: ReplyHandoffFrame[] = [];
      const state = window as unknown as ReplyHandoffWindow;
      state.__replyHandoff = { frames, raf: 0 };
      const sample = () => {
        const selected = document.querySelector<HTMLElement>(
          `${selector}[data-selected="true"]`,
        );
        const bar = document.querySelector<HTMLElement>(
          '[data-testid="thread-selection-bar"]',
        );
        const rowBox = selected?.getBoundingClientRect();
        const barBox = bar?.getBoundingClientRect();
        frames.push({
          selectionAligned: Boolean(
            rowBox &&
              barBox &&
              Math.abs(barBox.y - rowBox.y) < 1 &&
              Math.abs(barBox.height - rowBox.height) < 1,
          ),
          composer: Array.from(
            document.querySelectorAll('[contenteditable="true"]'),
          ).some((element) => element.textContent?.includes(text)),
          rows: document.querySelectorAll(selector).length,
        });
        state.__replyHandoff.raf = requestAnimationFrame(sample);
      };
      sample();
    },
    { text: replyText, selector: VISIBLE_THREAD_MESSAGE },
  );
  return {
    rowsBefore,
    stop: () =>
      page.evaluate(() => {
        const state = window as unknown as ReplyHandoffWindow;
        cancelAnimationFrame(state.__replyHandoff.raf);
        return state.__replyHandoff.frames;
      }),
  };
}

/**
 * Every frame shows the reply once, either still in its composer or as a new
 * message, and the composer never comes back once the message has replaced it.
 */
export function expectSeamlessReplyHandoff(
  frames: ReplyHandoffFrame[],
  rowsBefore: number,
) {
  const firstClosed = frames.findIndex((frame) => !frame.composer);
  expect(firstClosed).toBeGreaterThanOrEqual(0);
  expect(
    frames.filter((frame) => frame.composer && frame.rows > rowsBefore),
  ).toEqual([]);
  expect(
    frames.filter((frame) => !frame.composer && frame.rows <= rowsBefore),
  ).toEqual([]);
  expect(frames.filter((frame) => frame.rows > rowsBefore + 1)).toEqual([]);
  expect(frames.slice(firstClosed).filter((frame) => frame.composer)).toEqual(
    [],
  );
  expect(frames.at(-1)?.rows).toBe(rowsBefore + 1);
  expect(
    frames.slice(firstClosed).filter((frame) => !frame.selectionAligned),
  ).toEqual([]);
}

export async function requestMailSync(page: Page) {
  await page
    .evaluate(async () => {
      await window.__inboxZeroMailInspect?.requestSync?.();
    })
    .catch((error) => {
      if (!String(error).includes("Execution context was destroyed"))
        throw error;
    });
}

export async function seedDefaultSplitRule(emailAccountId: string) {
  await withClient(async (client) => {
    await deleteDefaultSplitRule(client, emailAccountId);
    await client.query(
      `INSERT INTO "Rule"
        (id, name, enabled, automate, "runOnThreads", "systemType",
         "emailAccountId", "createdAt", "updatedAt")
       VALUES ($1, 'Calendar', true, true, false, 'CALENDAR', $2,
               CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [DEFAULT_SPLIT_RULE_ID, emailAccountId],
    );
    await client.query(
      `INSERT INTO "Action"
        (id, type, "ruleId", "emailAccountId", label, "labelId",
         "createdAt", "updatedAt")
       VALUES ($1, 'LABEL', $2, $3, 'Project Alpha', $4,
               CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [
        DEFAULT_SPLIT_ACTION_ID,
        DEFAULT_SPLIT_RULE_ID,
        emailAccountId,
        DEFAULT_SPLIT_LABEL_ID,
      ],
    );
  });
}

export async function cleanupDefaultSplitRule(emailAccountId: string) {
  await withClient((client) => deleteDefaultSplitRule(client, emailAccountId));
}

async function deleteDefaultSplitRule(client: Client, emailAccountId: string) {
  await client.query(
    `DELETE FROM "MailSplit"
     WHERE "emailAccountId" = $1
       AND EXISTS (SELECT 1 FROM "MailSplitFilter" f WHERE f."mailSplitId" = "MailSplit".id AND f.kind = 'LABEL' AND f.value = $2)
       AND name = 'Calendar'`,
    [emailAccountId, DEFAULT_SPLIT_LABEL_ID],
  );
  await client.query(
    `DELETE FROM "Rule" WHERE id = $1 AND "emailAccountId" = $2`,
    [DEFAULT_SPLIT_RULE_ID, emailAccountId],
  );
}

export async function withClient<T>(callback: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return await callback(client);
  } finally {
    await client.end();
  }
}

export async function insertInboxMailInConversation(
  page: Page,
  input: {
    threadId: string;
    messageId: string;
    subject: string;
    from: string;
    bodyText?: string;
    bodyHtml?: string;
  },
) {
  const token = await readProviderAccessToken();
  const email = process.env.PLAYWRIGHT_TEST_EMAIL;
  if (!email) throw new Error("PLAYWRIGHT_TEST_EMAIL is missing");
  if (isMicrosoftPlaywright()) {
    return insertOutlookInboxReply(page, token, input);
  }
  const baseUrl = process.env.GOOGLE_BASE_URL;
  if (!baseUrl) throw new Error("GOOGLE_BASE_URL is missing");
  const inserted = await page.request.post(
    `${baseUrl}/gmail/v1/users/me/messages`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      data: {
        threadId: input.threadId,
        from: input.from,
        to: email,
        subject: input.subject,
        body_text: input.bodyText ?? "New mail in the archived conversation.",
        ...(input.bodyHtml ? { body_html: input.bodyHtml } : {}),
        labelIds: ["INBOX", "UNREAD"],
        internalDate: String(Date.now()),
      },
    },
  );
  expect(inserted.ok(), await inserted.text()).toBe(true);
  const message = (await inserted.json()) as { id: string };
  return message.id;
}

async function insertOutlookInboxReply(
  page: Page,
  token: string,
  input: { messageId: string; subject: string; bodyHtml?: string },
) {
  const baseUrl = process.env.MICROSOFT_BASE_URL;
  if (!baseUrl) throw new Error("MICROSOFT_BASE_URL is missing");
  const headers = {
    Authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  const draft = await page.request.post(
    `${baseUrl}/v1.0/me/messages/${input.messageId}/createReply`,
    { headers },
  );
  expect(draft.ok(), await draft.text()).toBe(true);
  const draftId = ((await draft.json()) as { id?: string }).id;
  if (!draftId) throw new Error("Outlook createReply did not return an id");
  const patched = await page.request.patch(
    `${baseUrl}/v1.0/me/messages/${draftId}`,
    {
      headers,
      data: {
        subject: input.subject,
        body: input.bodyHtml
          ? { contentType: "html", content: input.bodyHtml }
          : {
              contentType: "text",
              content: "New mail in the archived conversation.",
            },
        isRead: false,
      },
    },
  );
  expect(patched.ok(), await patched.text()).toBe(true);
  const moved = await page.request.post(
    `${baseUrl}/v1.0/me/messages/${draftId}/move`,
    {
      headers,
      data: { destinationId: "inbox" },
    },
  );
  expect(moved.ok(), await moved.text()).toBe(true);
  const message = (await moved.json()) as { id: string };
  return message.id;
}

export async function readProviderAccessToken() {
  const email = process.env.PLAYWRIGHT_TEST_EMAIL;
  if (!email) throw new Error("PLAYWRIGHT_TEST_EMAIL is missing");
  const token = await withClient(async (client) => {
    const result = await client.query<{ access_token: string | null }>(
      `SELECT account.access_token
       FROM "EmailAccount" email_account
       JOIN "Account" account ON account.id = email_account."accountId"
       WHERE email_account.email = $1`,
      [email],
    );
    return result.rows[0]?.access_token ?? null;
  });
  if (!token) throw new Error("Could not read the Playwright provider token");
  return token;
}

type ReplyHandoffFrame = {
  composer: boolean;
  rows: number;
  selectionAligned: boolean;
};

type ReplyHandoffWindow = {
  __replyHandoff: { frames: ReplyHandoffFrame[]; raf: number };
};

/** Removes a message a test inserted, so retries start from the seed. */
export async function deleteProviderMessage(page: Page, messageId: string) {
  const token = await readProviderAccessToken();
  const url = isMicrosoftPlaywright()
    ? `${process.env.MICROSOFT_BASE_URL}/v1.0/me/messages/${messageId}`
    : `${process.env.GOOGLE_BASE_URL}/gmail/v1/users/me/messages/${messageId}`;
  const response = await page.request.delete(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.ok(), await response.text()).toBe(true);
}

/** Drafts in the seeded reply conversation, as the mailbox reports them. */
export async function countReplyThreadDrafts(
  page: Page,
  emailAccountId: string,
) {
  const messages = await readReplyThreadMessages(page, emailAccountId);
  return messages.filter((message) => message.labelIds?.includes("DRAFT"))
    .length;
}

export async function countReplyThreadSentCopies(
  page: Page,
  emailAccountId: string,
  text: string,
) {
  const messages = await readReplyThreadMessages(page, emailAccountId);
  // Outlook discards a draft by moving it to Deleted Items, so only the Sent
  // copy counts as delivered.
  return messages.filter(
    (message) =>
      message.labelIds?.includes("SENT") &&
      `${message.textPlain ?? ""}${message.textHtml ?? ""}`.includes(text),
  ).length;
}

export async function readReplyThreadMessages(
  page: Page,
  emailAccountId: string,
) {
  const response = await page.request.get(
    "/api/threads/thr_playwright_reply?includeDrafts=true",
    { headers: { "X-Email-Account-ID": emailAccountId } },
  );
  expect(response.ok(), await response.text()).toBe(true);
  const { thread }: ThreadResponse = await response.json();
  return thread.messages;
}

/**
 * Waits for the stored layout to flip, since the preference outlives the test
 * and a save aborted by the next navigation would leak into the following spec.
 */
export async function toggleMailLayout(page: Page) {
  const [emailAccountId] = new URL(page.url()).pathname
    .split("/")
    .filter(Boolean);
  const readLayout = async () => {
    const response = await page.request.get("/api/mail/settings", {
      headers: { [EMAIL_ACCOUNT_HEADER]: emailAccountId },
    });
    if (!response.ok()) {
      throw new Error(`Mail settings request failed: ${response.status()}`);
    }
    return ((await response.json()) as MailSettingsResponse).layout;
  };
  const before = await readLayout();
  await page.getByRole("button", { name: "View options" }).click();
  await page.getByRole("menuitemcheckbox", { name: /^Split view/ }).click();
  await expect.poll(readLayout).not.toBe(before);
}

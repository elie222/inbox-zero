import { spawn } from "node:child_process";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { test } from "../playwright-test";
import { getEmailAccount } from "../account-test-helpers";
import {
  createSecondEmailAccount,
  deleteSecondEmailAccount,
} from "./account-test-helpers";
import { requireElectron } from "./hosted-electron-test-helpers";
import { LOCAL_BUDGET_MS, NETWORK_DELAY_MS } from "./latency-test-helpers";

// Five accounts plus All: more inboxes than a small view cache would hold, so
// a cache that only remembers recent tabs reloads pages while cycling.
const EXTRA_ACCOUNTS = 4;
// A switch between loaded inboxes swaps views without the network: a few
// milliseconds locally against a dev server, tens on the first visit to All,
// which resets its view. Any page load or server wait takes longer than the
// injected NETWORK_DELAY_MS, so it fails the per-switch budget outright,
// while the median catches a general slowdown without one busy frame on a
// slow CI machine failing the run.
const MEDIAN_SWITCH_BUDGET_MS = 100;

requireElectron();

const extras: Awaited<ReturnType<typeof createSecondEmailAccount>>[] = [];

test.afterEach(async () => {
  const cleanup = await Promise.allSettled(
    extras.map((extra) => deleteSecondEmailAccount(extra.accountId)),
  );
  extras.length = 0;
  const failed = cleanup.filter((result) => result.status === "rejected");
  if (failed.length > 0)
    throw new AggregateError(
      failed.map((result) => result.reason),
      "failed to delete test accounts",
    );
});

test("switches between desktop account tabs without loading a page", async ({
  page,
  baseURL,
}, testInfo) => {
  test.setTimeout(420_000);
  const authFile = process.env.PLAYWRIGHT_AUTH_FILE;
  if (!baseURL) throw new Error("Playwright baseURL is missing");
  if (!authFile) throw new Error("PLAYWRIGHT_AUTH_FILE is missing");

  const primary = await getEmailAccount(page);
  for (let index = 0; index < EXTRA_ACCOUNTS; index++)
    extras.push(await createSecondEmailAccount(primary.id));

  const result = await runAccountSwitchBench({
    appUrl: baseURL,
    storageState: authFile,
    accounts: [primary, ...extras],
  });
  await testInfo.attach("account-switch-bench.json", {
    body: JSON.stringify(result, null, 2),
    contentType: "application/json",
  });

  expect(result.warmedInboxes).toBe(result.expectedInboxes);
  expect(result.pageLoadsDuringSwitching).toEqual([]);
  for (const step of result.switches) {
    expect(step, step.target).toMatchObject({ selected: true, pageLoads: 0 });
    expect(step.rows, step.target).toBeGreaterThan(0);
    expect(step.ms, step.target).toBeLessThanOrEqual(LOCAL_BUDGET_MS);
  }
  const durations = result.switches
    .map((step) => step.ms)
    .sort((a, b) => a - b);
  expect(durations[Math.floor(durations.length / 2)]).toBeLessThanOrEqual(
    MEDIAN_SWITCH_BUDGET_MS,
  );
});

type AccountSwitchBenchResult = {
  warmUpMs: number | null;
  warmedInboxes: number;
  expectedInboxes: number;
  switches: {
    target: string;
    ms: number;
    swapMs: number;
    painted: boolean;
    selected: boolean;
    rows: number;
    pageLoads: number;
  }[];
  pageLoadsDuringSwitching: string[];
  memory: Record<string, unknown>;
};

function runAccountSwitchBench(input: {
  appUrl: string;
  storageState: string;
  accounts: { id: string; email: string }[];
}) {
  return new Promise<AccountSwitchBenchResult>((resolve, reject) => {
    const child = spawn(
      "node",
      ["__tests__/account-switch/run-account-switch-bench.mjs"],
      {
        cwd: join(process.cwd(), "../desktop"),
        env: {
          ...process.env,
          INBOX_ZERO_APP_URL: input.appUrl,
          ELECTRON_STORAGE_STATE: input.storageState,
          BENCH_ACCOUNTS: JSON.stringify(
            input.accounts.map(({ id, email }) => ({ id, email })),
          ),
          BENCH_NETWORK_DELAY_MS: String(NETWORK_DELAY_MS),
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
      for (const line of String(chunk).split("\n")) {
        if (line.startsWith("ACCOUNT_SWITCH_"))
          process.stdout.write(`${line}\n`);
      }
    });
    child.on("error", reject);
    child.on("close", (code) => {
      const line = stdout
        .split("\n")
        .find((item) => item.startsWith("ACCOUNT_SWITCH_BENCH "));
      if (code !== 0 || !line) {
        reject(
          new Error(
            `account switch bench exited ${code}\n${stdout}\n${stderr}`,
          ),
        );
        return;
      }
      resolve(JSON.parse(line.slice("ACCOUNT_SWITCH_BENCH ".length)));
    });
  });
}

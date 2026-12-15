import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const counts = {
  productionEvents: "count()",
  syncEvents: "countif(sync)",
  syncEventsWithErrorMessage:
    "countif(sync and isnotempty(['fields.errorMessage']))",
  paginationStalls: `countif(message in (
    'Gmail history continuation did not advance',
    'Gmail backfill continuation did not advance',
    'Stopping Outlook pagination on a non-advancing next link',
    'Stopped Outlook backfill on a non-advancing page',
    'Stopped Outlook contact search on an invalid or repeated page'
  ) or ['fields.errorMessage'] in (
    'Outlook pagination returned an invalid or repeated page',
    'Invalid conversation continuation',
    'Invalid or repeated conversation continuation',
    'Gmail backfill continuation did not advance',
    'Gmail history continuation did not advance'
  ))`,
  followUpStalls:
    "countif(message == 'Stopping follow-up scan after repeated page token')",
  incompleteSenderListings: `countif(message in (
    'Failed to list all messages for sender', 'Failed to list messages from sender'
  ))`,
  syncErrors: "countif(sync and level == 'error')",
  syncServerErrors: `countif(sync and level == 'error' and message in (
    'Unhandled error', 'Failed to create email provider'
  ))`,
  providerUnavailable: `countif(message == 'Mail sync provider unavailable'
    or (sync and message == 'Outlook service unavailable for url'))`,
  heldSendDuplicateAttempts:
    "countif(message == 'Suppressed duplicate held send attempt')",
};

const aggregate = `
| where ['vercel.environment'] == 'production'
| extend sync = ['fields.scope'] in (
    'mail/v1/bootstrap', 'mail/v1/scopes', 'mail/v1/enumeration',
    'mail/v1/changes', 'mail/v1/changes-batch', 'mail/v1/hydration'
  )
| summarize ${Object.entries(counts)
  .map(([name, expression]) => `${name}=${expression}`)
  .join(",\n")}
`;

export function readCounts(output) {
  const row = JSON.parse(output);
  return Object.fromEntries(
    Object.keys(counts).map((name) => {
      if (!Number.isSafeInteger(row[name]) || row[name] < 0)
        throw new Error("Invalid aggregate");
      return [name, row[name]];
    }),
  );
}

export function queryCounts(source) {
  const result = spawnSync(
    "axiom",
    [
      "query",
      "--no-spinner",
      "--format=json",
      "--start-time=-1h",
      "--end-time=now",
      `${source} ${aggregate}`,
    ],
    { encoding: "utf8", timeout: 45_000 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`Axiom query exited with ${result.signal ?? result.status}. Check authentication and dataset access.`);
  if (result.stderr.trim()) throw new Error("Axiom query returned warnings.");
  try {
    return readCounts(result.stdout);
  } catch {
    throw new Error("Axiom returned an invalid or incomplete aggregate.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const row = queryCounts("['logs']");
    console.log(JSON.stringify({ window: "1h", ...row }));
    if (!row.productionEvents) console.error("No production logs in this window.");
    else if (!row.syncEvents) console.error("No scoped sync logs. Successful syncs can be silent.");
    process.exitCode = healthExitCode(row);
  } catch (error) {
    console.error("Mail health unavailable.", error.message);
    process.exitCode = 2;
  }
}

export function healthExitCode(row) {
  if (!row.productionEvents) return 2;
  if (
    row.paginationStalls ||
    row.followUpStalls ||
    row.incompleteSenderListings ||
    row.syncServerErrors ||
    row.providerUnavailable ||
    row.heldSendDuplicateAttempts
  ) return 1;
  return row.syncEvents ? 0 : 2;
}

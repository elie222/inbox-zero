import assert from "node:assert/strict";
import { test } from "node:test";
import { healthExitCode, queryCounts, readCounts } from "./mail-health.mjs";

const expected = {
  productionEvents: 15,
  syncEvents: 5,
  syncEventsWithErrorMessage: 1,
  paginationStalls: 4,
  followUpStalls: 1,
  incompleteSenderListings: 1,
  syncErrors: 3,
  syncServerErrors: 2,
  providerUnavailable: 2,
  heldSendDuplicateAttempts: 2,
};

test("only exposes complete, non-negative aggregate counts", () => {
  assert.deepEqual(
    readCounts(JSON.stringify({ ...expected, extra: "private" })),
    expected,
  );
  for (const syncErrors of [undefined, null, -1, 0.2, "1"]) {
    assert.throws(() =>
      readCounts(JSON.stringify({ ...expected, syncErrors })),
    );
  }
});

test("quiet sync logs neither imply an outage nor mask other signals", () => {
  const empty = Object.fromEntries(Object.keys(expected).map((key) => [key, 0]));
  assert.equal(healthExitCode(empty), 2);
  const quiet = { ...empty, productionEvents: 10 };
  assert.equal(healthExitCode(quiet), 2);
  assert.equal(healthExitCode({ ...quiet, syncEvents: 1 }), 0);
  assert.equal(healthExitCode({ ...quiet, syncEvents: 1, syncErrors: 1 }), 0);
  assert.equal(healthExitCode({ ...quiet, syncEvents: 1, syncErrors: 1, syncServerErrors: 1 }), 1);
  for (const signal of [
    "paginationStalls",
    "followUpStalls",
    "incompleteSenderListings",
    "providerUnavailable",
    "heldSendDuplicateAttempts",
  ]) {
    assert.equal(healthExitCode({ ...quiet, [signal]: 1 }), 1, signal);
    assert.equal(healthExitCode({ ...quiet, syncEvents: 1, [signal]: 1 }), 1, signal);
  }
});

test("Axiom counts only matching production events", {
  skip: !process.argv.includes("--live-axiom"),
}, () => {
  const duplicate = "Suppressed duplicate held send attempt";
  const events = [
    { message: "Stopping Outlook pagination on a non-advancing next link" },
    { message: "Stopping follow-up scan after repeated page token" },
    { message: "Failed to list all messages for sender" },
    {
      message: "Mail sync provider unavailable",
      scope: "mail-health",
      error: "Outlook pagination returned an invalid or repeated page",
    },
    { scope: "mail/v1/enumeration", level: "error" },
    { scope: "mail/v1/scopes", message: "Outlook service unavailable for url" },
    { scope: "mail/v1/operations", message: "Outlook service unavailable for url" },
    { message: "Gmail history continuation did not advance" },
    { error: "Invalid conversation continuation" },
    { scope: "mail/v1/changes", error: "retrying" },
    { scope: "mail/v1/operations", level: "error", message: "Unhandled error" },
    { scope: "mail/v1/changes", level: "error", message: "Unhandled error" },
    { scope: "mail/v1/scopes", level: "error", message: "Failed to create email provider" },
    { message: duplicate },
    { message: duplicate },
    { message: duplicate, environment: "preview" },
  ].map((event) => ({ environment: "production", level: "warn", ...event }));
  const query = `print events=dynamic(${JSON.stringify(events)})
    | mv-expand events
    | project ['vercel.environment']=tostring(events.environment),
      ['fields.scope']=tostring(events.scope), ['fields.errorMessage']=tostring(events.error),
      message=tostring(events.message), level=tostring(events.level)
    `;
  assert.deepEqual(queryCounts(query), expected);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { queryCounts, readCounts } from "./mail-health.mjs";

const expected = {
  productionEvents: 9,
  syncEvents: 3,
  syncEventsWithErrorMessage: 2,
  paginationStalls: 2,
  followUpStalls: 1,
  incompleteSenderListings: 1,
  syncErrors: 1,
  providerUnavailable: 1,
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
      scope: "mail/v1/changes-batch",
      error: "Outlook pagination returned an invalid or repeated page",
    },
    { scope: "mail/v1/enumeration", level: "error" },
    { scope: "mail/v1/changes", error: "retrying" },
    { scope: "mail/v1/operations", level: "error" },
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

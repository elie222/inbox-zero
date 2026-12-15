# Mail health

With the Axiom CLI authenticated for read access, run `node scripts/mail-health.mjs` from the repository root. It makes one aggregate query over the last hour of production logs. Exit 0 means no stalls, incomplete listings, recognized sync server errors, provider-unavailable warnings or held-send replays, 1 means at least one of those signals was observed, and 2 means missing production or scoped sync logs, a missing or unauthenticated CLI, a timeout, query warnings or an unusable result. No alerts are configured.

Run `node scripts/mail-health.test.mjs --live-axiom` to check the same filters against synthetic rows using APL `print`. This requires CLI access but reads no dataset and ingests nothing. Omit the flag for offline output validation.

Counts represent log events. A single incident may produce multiple events or match multiple categories. Compare equal windows after deployment and check traffic before interpreting zeros.

- `productionEvents` and `syncEvents` count log entries. Healthy sync requests can be silent, so zero scoped entries are inconclusive. A detected regression still takes precedence and returns 1. `syncEventsWithErrorMessage` includes retry warnings and is diagnostic only.
- `paginationStalls` counts recognized invalid or repeated continuation errors and provider stop warnings. `followUpStalls` tracks repeated tokens in follow-up scans separately.
- `incompleteSenderListings` counts Gmail and Outlook sender listing failures. The Outlook trace for the same failure is excluded.
- `syncErrors` counts error-level events, including invalid requests. It is diagnostic only and does not change the exit code.
- `syncServerErrors` is the subset of sync errors where middleware reports an unhandled exception or failed provider initialization. Both paths return HTTP 500 and trigger exit 1. Other 5xx responses may lack these logs.
- `providerUnavailable` counts provider-unavailable warnings across bootstrap, scope discovery, enumeration, changes, batch changes and hydration. This includes Graph errors mapped to HTTP 503 by sync route middleware. Warnings cover HTTP 5xx responses, unavailable Outlook folders and known Graph pagination failures. Unclassified exceptions do not establish an outage. A batch may report multiple unavailable reads.
- `heldSendDuplicateAttempts` counts matching durable operations encountered again during undo-window delivery, including crash recovery. Polls and failed scheduling claims never reach this guard. This signal does not establish duplicate delivery.

The unavailable and held replay warnings require the instrumented version. Quiet paths, silent client stalls and unlogged failures are invisible to this check.

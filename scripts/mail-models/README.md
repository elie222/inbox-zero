# Mail workflow checks

Run `pnpm verify:models` from the root with Node 24 and installed dependencies.
The second web test shard runs this command. The checker runs in a temporary
directory, with two processes at most and a 90 second timeout per model.
The web app imports only the decision functions. No checker runs in the app.

Each TypeScript model exports actions and an invariant. TLA-ts explores
reachable states until its queue is empty. The runner checks minimum state
counts and also requires specific counterexamples from temporary mutations
of the production policy. Removing the lock during discard must violate
`exclusive`. Picking the oldest available draft must violate `oneEditor`.
Additional counterexamples are described below.

Nightly mail verification runs the models again, the full SQLite suite and
`node scripts/mail-models/deep.mjs`. This last check compares delivery IDs to
a reference queue over 500 rotations and every possible opening position,
including when sync has removed that copy. It runs outside the app.

| Model | Bounded inputs and guarantee | Implementation exercised |
| --- | --- | --- |
| accountOrder | One desktop scheduler handles up to three saves from windows sharing a queue. Each batch gets one read and at most one retry. A save during a read defers publication. A save during the retry wait takes the next read. If both trailing attempts fail, the last skipped success keeps its original read ID and windows must revalidate locally. Letting the retry run ahead of a queued save or treating a fallback as confirmed violates `confirmLatestSave`. The model assumes serial reads and represents each cooldown by its expiry. | shouldStartAccountOrderRead and afterAccountOrderRead |
| accountPreview | One window, up to two overlapping saves, two desktop reads with increasing IDs and one successful local refresh. A confirmation can reuse the first read as a fallback. The window rejects reads that predate the refresh, interrupt a local read or have different accounts. Rejection and watchdog expiry can dismiss only their own preview. An accepted read must have started after the drop to dismiss that preview. Letting any accepted read dismiss it violates `protectAccountPreview`. The model omits pointer motion and allows repeated callbacks. | acceptsAccountOrder and retireAccountPreview |
| accountRead | One account read, one reset on save and one refresh with distinct request identities. Either read can succeed or fail first. Cleanup runs separately from notification. Only the current read may notify subscribers on success or clear the shared request on settlement. Checking only for a nonempty slot lets the old read publish or clear the refresh after reset, violating `preserveCurrentRead`. Direct callers still receive their own result or error. | isCurrentAccountRead |
| visibility | One refused clear after another tab saves, with a possible local replacement. The next read must see the stored reply if the original empty slot remains. Removing the identity guard invalidates a subsequent discard. Assumes immutable local entries. | invalidateDiscardedSlot |
| resume | An empty row after a lost discard or a conflicting Undo save is reusable only by the matching clear ID. Treating a foreign clear as owned resurrects discarded text. A writer retries after an uncertain clear and a reload. It may adopt its original unchanged revision or its own replay. Ignoring ownership locks out the replay and accepts a competing writer with the same revision. | canResumeReplyWriter and ownsClearedReply |
| deferred | One restart before or after cancellation or delivery of a held send, with an operation subscription scheduled on `wait`. Pending cleanup cannot delete a cancelled draft or reopen an unresolved send, and must settle to clear or restore once settlement is observed. Treating cancellation as delivery or always returning `wait` violates `clearOnlyDelivered`. | deferredCleanupAction |
| sentClear | One held send that fails, is cancelled or succeeds. Only success enters cleanup in this model. One failed cleanup and reload, with a possible later edit or recreated request before selection or between selection and conditional cleanup. A conflicting cleanup must read the survivor. Assuming durable browser storage and conditional engine writes, only the original sent revision may be hidden and cleared. Treating a conflict as success violates `hideOnlySentRevision`. | shouldClearAfterDelivery, retrySentClear and afterSentClearRetry |
| clearAck | A failed clear or lost reply followed by one read at the next revision or a later revision. Only a confirmed failure may restore the original local entry while its account remains active. Losing both the acknowledgement and the read requires a fresh lookup. A queued backup can only replay at its pre-clear revision. Confirmation requires this clear’s ID. A later discard cannot authorize this writer to reuse its revision. Accepted sends never roll back into an editable reply. Removing the exact revision check violates `onlyConfirmNextClear`. | confirmedClear and afterClearFailure |
| saveConflict | One active client, at most three save attempts. Each conflict can report an absent or competing row. An absent row requires a conditional create, a present row requires comparison, and exhaustion must refuse the save. Treating a missing row as present violates `boundedRetry`. | replySaveConflict |
| editRetry | One queued edit at time 2 reads a conflicting revision with time 1, 2 or 3. Only the same writer can break a tie. A live retry keeps queued mailbox changes, while a page-exit backup merges later mailbox references. Ignoring ownership overwrites another tab’s simultaneous save and violates `preserveConcurrentEdit`. Assumes comparable clocks and an atomic revision check on retry. | replyEditRetry |
| readback | Undo loses its response. Another writer can take revision 2 before Undo commits or resave at revision 3. Matching text may be shown, but a queued discard requires the recovery write ID and exact revision. Assumes SQLite increments each draft revision by one and checks it atomically at clear. | reconcileUndoSave |
| recovery | One late Undo save, one queued edit or discard, offline failure, lost response with successful readback, competing tab, client change and sign-out. Publishing over a queued writer violates `preserveOwnership`. | afterUndoSave and reconcileUndoSave |
| backup | Three edit times relative to a recovered snapshot. Replacing a different edit on a tie violates `preserveNewest`. | keepDraftBackup |
| backupOwnership | One accepted offline writer at time 1 and one stale writer saving at time 2 across pagehide, rejection, and commit. Selecting an unaccepted edit over the accepted writer or letting a rejected save clear an older backup violates `preserveOwnerBackup`. | selectBackupToPersist and shouldForgetKeptBackup |
| outbox | One matching attempt ID. Accept, lose response, retry, confirm or cancel. Accepting another result after releasing the worker claim violates `settleOnce`. | canSettleAttempt |
| delivery | Up to 52 autosaves and one open. Dropping the opened ID when limiting delivery to 50 copies violates `preserveOpenedCopy`. | draftMessageIdsForDelivery |
| compose | One owner, send, discard, pop-out, completion. Only idle accepts a claim. | claimComposeAction |
| copies | One original and two replacements. Sync can add and remove copies out of order. Select the newest available one. | newestAvailableCopy |
| handoff | Two text values, one in-flight save, close, reopen, close again, send. The send barrier must see an unfinished write. | closeDraftSession and an abstract session registry |
| undo | A cancellation can lose its offer or reach the deadline before failure. Retry requires a live offer. | canRetryUndo |
| sync | One queued send, a cleared reply slot, one new reply and one late save callback. Undo or failure keeps copies visible. Clearing the slot and starting another reply before the callback violates `hideOnlySendingCopies` when session matching is disabled. | lateDraftCopiesToHide |
| projection | One message ID shared by two accounts, one archive then one restore, sync and retirement. Only matching active changes apply, in order. | deriveEffectiveMessage |
| preview | One settled reader handoff, one competing preview, repeated sync. Restore a displaced reply once the overlay is free unless navigation cancels it. Clearing B to reveal search results must not reopen A. Counterexample: open B, displace A, close B. Consuming restoration while B is open strands A. | shouldRestorePreview |
| read | One unread preview handoff, sync displacement, restoration and recovery. If sync displaces the reply before the read effect, the effect must not queue a read. Dropping the displacement guard allows sync then read to violate `refusedStaysUnread`. | canAutoReadPreview |
| downloads | One conversation-owned draft download, one page change or collapse, one replacement and one completion. Paging out alone must preserve the transfer. A send or local editor suppressing the draft cancels it. A replacement must be both recorded and available before completion to cancel the old download. Sync and recording may arrive in either order. Assumes a shared copy history or a recorded session link. Independent drafts cannot be matched by thread alone. | draftDownloadInvalidated |
| tabHandover | Two tab owners, one follower, handover, disposal, a delayed snapshot from the retiring owner, and a call targeted to the new owner. Dropping owner fencing on snapshots or calls violates `fencedOwnerTraffic`. | shouldOwnerHandleTabMessage, shouldFollowerAcceptTabMessage, and tabFollowerOnOwner |
| workerSession | One worker host across `idle`, `starting`, `running`, and `closing` with two accounts, observation handles, and late snapshot emissions. Allowing a mismatched account start or posting snapshots for closed handles violates `fencedWorkerSession`. | workerStartAction, shouldWorkerHandleRequest, and shouldWorkerPostSnapshot |
| optimisticArchive | One archived thread across IPC admission, pushed mailbox snapshots, rejection, and undo. Dropping the overlay to `visible` on admission while the source snapshot still contains the thread violates `noFlashBackAndUndoVisible`. | nextOptimisticArchivePhase |
| readerAdvance | Archiving open thread `A` advances to `B` while admission is in flight, interleaved with `B` settling on screen, slow IPC delay, navigation to `C`, and late failure. Rolling back to `A` after `B` has settled or after the rollback delay elapses violates `neverHijackSettledReader`. | shouldRollbackReaderAfterFailedRemoval |
| listSelectionFocus | Inserting and removing rows above focused and anchored thread `b`, plus removing `b`. Falling back to a positional index while `b` is still present violates `focusAndAnchorStable`. | reconcileFocusedIndex and reconcileSelectionAnchors |

## Changing a workflow

1. Keep the decision deterministic. Pass in time and identity. Represent
   external completions, including failure and timeout, as separate actions.
   Keep I/O in the caller. The model type check excludes browser and Node
   globals. Konsistent checks the import boundary for the compose policy.
2. Write an invariant independent of the implementation. Register the model
   and its minimum reachable state count in `verify.mjs`. Check a broken
   version and keep the counterexample as a regression test.
3. Exercise the real callers. The web suites for EmailThread, useComposeAction,
   useProviderDraftAutosave, undo-send and reply-drafts cover lifecycle and
   rendering behavior outside these models. The [Quint send model](../../apps/web/specs/README.md)
   covers server cleanup when a tab closes.
4. The projection fixture enumerates the 16 input combinations. SQLite replays
   each with a sync update and a file-backed restart. To intentionally change
   the contract run `node scripts/mail-models/verify.mjs --write-vectors`,
   review the JSON diff and synchronize the fixture with client test suites.

These checks cover safety within the stated bounds. They do not prove eventual
delivery, provider behavior, React scheduling, arbitrary numbers of writers,
or process crashes at every instruction. SQLite reopen checks durable state
after a clean close. The separate crash tests cover interrupted transactions.

The scheduledCompletion model checks both orders of one immediate failure
and the last delayed success on one rule. It assumes an atomic conditional
update. Allowing completion from ERROR erases an earlier failure and violates
preserveFailure. Provider delivery and process crashes are outside this model.

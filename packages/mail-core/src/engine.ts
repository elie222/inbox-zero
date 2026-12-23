import type {
  Admission,
  SubmitConversationCommand,
  SubmitMetadataCommand,
} from "./commands";
import type {
  DraftReadResult,
  StoredDraft,
  DraftSaveResult,
  SaveDraft,
  SubmitSend,
} from "./drafts";
import type {
  ConversationKey,
  DraftKey,
  LocalRevision,
  MessageKey,
  OperationKey,
} from "./identities";
import { HELD_SEND_CANCEL_TIMEOUT_MS, type OperationState } from "./operations";
import {
  MAX_CHANGES_BATCH_READS,
  type MailboxSource,
  type SyncReadResult,
} from "./ports/mailbox-source";
import type {
  AccountSyncState,
  ConversationPage,
  MailStore,
  SyncStreamPosition,
} from "./ports/mail-store";
import type {
  CancelResult,
  ExecutionResult,
  OperationExecutor,
} from "./ports/operation-executor";
import type { AssistantStateSource } from "./ports/assistant-source";
import type { ScopeDescriptor } from "./ports/mailbox-source";
import type { HostRuntime } from "./ports/runtime";
import { webCryptoSha256 } from "./canonical";
import { extractTextPredicates } from "./query-semantics";
import type {
  ContactSuggestion,
  ContactSuggestionQuery,
  ConversationQuery,
  MailboxCountsQuery,
  MailboxCountsView,
  MailboxView,
  MailPredicate,
  QueryHandle,
} from "./queries";
import {
  createQueryRegistry,
  mailboxCountsQueryKey,
  mailboxQueryKey,
} from "./subscriptions";
import type { ProviderChange, SyncPage } from "./sync";
import type { ConversationView } from "./ports/mail-store";

const MAX_BOOTSTRAP_PAGES_PER_RUN = 25;
const NON_ADVANCING_BOOTSTRAP_RETRY_MS = 60_000;
const IDLE_CATCH_UP_INTERVAL_MS = 60_000;
// A lane is abandoned after this long, so a request that never settles
// cannot keep its account from syncing again.
const SYNC_LANE_TIMEOUT_MS = 2 * 60_000;
// Bootstrap scans share this budget per account pass; unfinished streams
// get the first turn on the next pass.
const SYNC_LANE_BOOTSTRAP_SLICE_MS = 2000;
const SYNC_LANE_RETRY_MIN_MS = 1000;
const SYNC_LANE_RETRY_MAX_MS = 60_000;
// Folder discovery and low-priority streams (such as custom Outlook folders)
// change rarely and cost a provider call each, so they run on a slower clock.
const LOW_PRIORITY_CATCH_UP_INTERVAL_MS = 10 * 60_000;
const BLOCKED_AUTH_RETRY_INTERVAL_MS = 15 * 60_000;
// A sync request (a provider push, the tab coming back) refreshes them only
// when they have not run recently, so a burst of pushes stays cheap.
const LOW_PRIORITY_REQUESTED_MIN_INTERVAL_MS = 2 * 60_000;
// Discovery can omit a valid folder when a child listing fails.
const MISSING_SCOPE_PROBE_MS = 6 * 60 * 60_000;
const MAX_MAILBOX_WINDOW_PAGES = 40;
// Change history replays oldest first. A stream still behind after this many
// pages, such as one reopened after days away, takes the provider's newest
// page first so new mail shows without waiting for the whole replay.
const NEWEST_PAGE_AFTER_BACKLOG_PAGES = 2;

export type WorkAdmission =
  | { status: "scheduled" | "already_satisfied" }
  | { status: "rejected"; code: "invalid_account" | "storage_unavailable" };

export type MailDiagnostics = {
  accountId: string;
  revision: LocalRevision;
  connection: "ready" | "offline" | "blocked_auth";
  coverage: import("./queries").Coverage[];
  pendingOperations: number;
  uncertainOperations: number;
  pendingJobs: number;
  oldestPendingAtMs: number | null;
  commands: Array<{
    operationId: string;
    status: OperationState["status"];
    kind: string;
    changeKind: string | null;
    change: Record<string, unknown> | null;
    messageIds: string[];
    conversationIds: string[];
  }>;
};

/** How far one account's local mailbox may lag its provider. */
export type MailSyncFreshness = {
  provider: "google" | "microsoft";
  connection: "ready" | "offline" | "blocked_auth";
  /** Null when no inbox mail is stored. */
  newestInboxMessageAgeMs: number | null;
  streams: number;
  /** Paging through a change backlog instead of caught up. */
  streamsBehind: number;
  /** Waiting for a retry or missing-folder probe. */
  streamsPaused: number;
  /** Time since the last catch-up of the stalest paused stream, including low-priority folders. */
  oldestPausedStreamCaughtUpAgeMs: number | null;
  /**
   * Longest a regularly checked stream has gone without finishing a caught-up
   * round, counted from when this engine started syncing the account if it
   * hasn't finished one yet. Null before this engine has synced the account.
   */
  oldestStreamCaughtUpAgeMs: number | null;
};

export type MailboxWindowHandle = QueryHandle<MailboxView> & {
  loadMore(): Promise<void>;
};

export type MailboxWindowOptions = {
  pageCount?: number;
};

export type MailClient = {
  queryContactSuggestions?(
    query: ContactSuggestionQuery,
  ): Promise<ContactSuggestion[]>;
  observeMailbox(query: ConversationQuery): QueryHandle<MailboxView>;
  observeMailboxCounts(
    query: MailboxCountsQuery,
  ): QueryHandle<MailboxCountsView>;
  observeMailboxWindow?(
    query: ConversationQuery,
    options?: MailboxWindowOptions,
  ): MailboxWindowHandle;
  observeConversation(
    key: ConversationKey,
    page: ConversationPage,
  ): QueryHandle<ConversationView>;
  observeOperation(key: OperationKey): QueryHandle<OperationState>;
  submitMetadata(input: SubmitMetadataCommand): Promise<Admission>;
  submitConversations(input: SubmitConversationCommand): Promise<Admission>;
  saveDraft(input: SaveDraft): Promise<DraftSaveResult>;
  readDraft(key: DraftKey): Promise<DraftReadResult>;
  listDrafts(accountId: string): Promise<StoredDraft[]>;
  submitSend(input: SubmitSend): Promise<Admission>;
  cancelOperation(
    key: OperationKey,
  ): Promise<
    | { status: "cancelled"; revision: LocalRevision }
    | { status: "too_late" | "not_found" | "unavailable" }
  >;
  requestSync(accountIds: string[]): Promise<WorkAdmission>;
  ensureMessageContent(key: MessageKey): Promise<WorkAdmission>;
  getDiagnostics(accountId: string): Promise<MailDiagnostics>;
  purgeAccount(accountId: string): Promise<LocalRevision>;
  /** Purges every local account outside `accountIds`; an empty list is ignored. */
  retainAccounts(accountIds: string[]): Promise<void>;
  close?(): Promise<void>;
};

export type MailEngine = MailClient & {
  runUntil(deadlineMs: number, signal?: AbortSignal): Promise<void>;
  inspect(): Promise<import("./ports/mail-store").MailStoreInspection>;
  getSyncFreshness(): Promise<MailSyncFreshness[]>;
  close(): Promise<void>;
};

export function createMailEngine(input: {
  store: MailStore;
  source: MailboxSource;
  executor: OperationExecutor;
  runtime: HostRuntime;
  ownerId?: string;
  assistant?: AssistantStateSource;
  idleCatchUpIntervalMs?: number;
  syncLaneTimeoutMs?: number;
  /** Committed incremental changes only; bootstrap and backfill never emit. */
  onSyncPageCommitted?: (page: SyncPage) => void;
}): MailEngine {
  const { store, source, executor, runtime } = input;
  const idleCatchUpIntervalMs =
    input.idleCatchUpIntervalMs ?? IDLE_CATCH_UP_INTERVAL_MS;
  const syncLaneTimeoutMs = input.syncLaneTimeoutMs ?? SYNC_LANE_TIMEOUT_MS;
  const ownerId = input.ownerId ?? "local-owner";
  // A previous engine with this owner id can only have stopped, since one
  // owner runs at a time; its unfinished reads are this engine's to redo.
  let readOnlyClaimsReleased = false;
  let idleWakers: Array<() => void> = [];
  // Counts wakes, so one that arrives before a run starts waiting still counts.
  let wakeGeneration = 0;
  const assistant = input.assistant;
  const queries = createQueryRegistry();
  let evictedForCurrentPressure = false;
  const idleCatchUpGates = new Map<string, IdleCatchUpGate>();
  const syncLaneStates = new Map<string, SyncLaneState>();
  const accountPurgeEpochs = new Map<string, number>();
  const purgingAccountCounts = new Map<string, number>();

  function beginAccountPurge(accountId: string) {
    purgingAccountCounts.set(
      accountId,
      (purgingAccountCounts.get(accountId) ?? 0) + 1,
    );
  }

  function endAccountPurge(accountId: string) {
    const remaining = (purgingAccountCounts.get(accountId) ?? 0) - 1;
    if (remaining <= 0) purgingAccountCounts.delete(accountId);
    else purgingAccountCounts.set(accountId, remaining);
  }
  let nextSyncLaneId = 0;
  const syncLaneErrors: unknown[] = [];
  const remoteSearches = new Map<string, RemoteSearch>();
  let nextRemoteSearchId = 0;
  // A changes page read before a command settled still shows the command's
  // messages as they were, and applying it afterwards would undo what the
  // command confirmed until the next catch-up. Each read remembers how many
  // commands had settled when it started and skips messages settled since.
  let settledCommandCount = 0;
  const messagesSettledAt = new Map<string, number>();
  const openChangeReads = new Map<number, number>();
  let closed = false;

  return {
    queryContactSuggestions(query) {
      return store.readContactSuggestions(query);
    },
    observeMailbox(query) {
      requestRemoteSearchPages(query, 1);
      return queries.observe(
        mailboxQueryKey(query),
        () =>
          store.readMailboxView(query).then((result) => ({
            revision: result.revision,
            data: { ...result.view, searchStatus: mailboxSearchStatus(query) },
          })),
        query.accountIds,
      );
    },
    observeMailboxCounts(query) {
      return queries.observe(
        mailboxCountsQueryKey(query),
        () =>
          store.readMailboxCounts(query).then((result) => ({
            revision: result.revision,
            data: result.view,
          })),
        query.accountIds,
      );
    },
    observeMailboxWindow(query, options) {
      let pageCount = normalizePageCount(options?.pageCount);
      requestRemoteSearchPages(query, pageCount);
      const key = `mailbox-pages:${runtime.randomId()}`;
      const handle = queries.observe(
        key,
        () =>
          store.readMailboxWindow(query, pageCount).then((result) => ({
            revision: {
              databaseEpoch: `${result.revision.databaseEpoch}:pages:${pageCount}`,
              sequence: result.revision.sequence,
            },
            data: { ...result.view, searchStatus: mailboxSearchStatus(query) },
          })),
        query.accountIds,
      );
      return {
        ...handle,
        async loadMore() {
          pageCount += 1;
          requestRemoteSearchPages(query, pageCount);
          await queries.refreshKey(key);
        },
      };
    },
    observeConversation(key, page) {
      return queries.observe(
        `conversation:${key.accountId}:${key.conversationId}:${page.after ?? ""}:${page.pageSize}:${JSON.stringify(page.checkMessageIds ?? [])}:${Boolean(page.includeUnscopedDeletions)}`,
        () =>
          store.readConversation(key, page).then((result) => ({
            revision: result.revision,
            data: result.view,
          })),
        [key.accountId],
        key.conversationId,
        { publishRevisionChanges: Boolean(page.checkMessageIds?.length) },
      );
    },
    observeOperation(key) {
      return queries.observe(`operation:${key.accountId}:${key.operationId}`, async () => {
        const result = await store.readOperation(key);
        return {
          revision: result.revision,
          data: result.operation ?? {
            key,
            status: "failed",
            authority: "backend",
            attempts: 0,
            nextAttemptAtMs: null,
            error: { code: "not_found", retryable: false },
          },
        };
      }, [key.accountId]);
    },
    async submitMetadata(command) {
      const admission = await store.admitMetadata(command);
      await queries.refreshAccount(command.accountId);
      return admission;
    },
    async submitConversations(command) {
      const admission = await store.admitConversations(command);
      await queries.refreshAccount(command.accountId);
      return admission;
    },
    saveDraft(inputDraft) {
      return store.saveDraft(inputDraft);
    },
    readDraft(key) {
      return store.readDraft(key);
    },
    listDrafts(accountId) {
      return store.listDrafts(accountId);
    },
    async submitSend(send) {
      const admission = await store.admitSend(send);
      await queries.refreshAccount(send.draft.accountId);
      return admission;
    },
    async cancelOperation(key) {
      const local = await store.cancelOperation(key);
      if (local.status !== "too_late") {
        await queries.refreshAccount(key.accountId);
        return local;
      }
      const held = await store.readHeldSend(key);
      if (!held || !executor.cancel) return local;
      // The server may commit before the HTTP timeout. Repeating the same
      // cancellation returns its recorded result without sending again.
      const retryMs = 5000;
      for (const timeoutMs of [
        HELD_SEND_CANCEL_TIMEOUT_MS - retryMs,
        retryMs,
      ]) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let remote: CancelResult;
        try {
          remote = await executor.cancel({
            operation: held,
            signal: controller.signal,
          });
        } catch (error) {
          if (!controller.signal.aborted) throw error;
          continue;
        } finally {
          clearTimeout(timer);
        }
        if (remote.status === "unavailable" && controller.signal.aborted)
          continue;
        if (remote.status !== "cancelled") return { status: remote.status };
        const result = await store.cancelHeldSend(key);
        await queries.refreshAccount(key.accountId);
        return result;
      }
      return { status: "unavailable" };
    },
    async requestSync(accountIds) {
      if (accountIds.length === 0) {
        return { status: "rejected", code: "invalid_account" };
      }
      for (const accountId of accountIds) {
        const gate = idleCatchUpGates.get(accountId);
        if (gate) requestCatchUp(gate);
      }
      await store.releaseDeferredOperations({
        accountIds,
        nowMs: runtime.nowMs(),
      });
      return { status: "scheduled" };
    },
    async ensureMessageContent(key) {
      await store.enqueueHydration({
        keys: [key],
        purpose: "body",
        priority: "interactive",
      });
      wakeIdleRun();
      return { status: "scheduled" };
    },
    getDiagnostics(accountId) {
      return store.getDiagnostics(accountId);
    },
    async purgeAccount(accountId) {
      accountPurgeEpochs.set(
        accountId,
        (accountPurgeEpochs.get(accountId) ?? 0) + 1,
      );
      beginAccountPurge(accountId);
      stopSyncLane(accountId);
      idleCatchUpGates.delete(accountId);
      forgetRemoteSearches(accountId);
      try {
        const revision = await store.purgeAccount(accountId);
        await queries.refreshAccount(accountId);
        return revision;
      } finally {
        endAccountPurge(accountId);
      }
    },
    async retainAccounts(accountIds) {
      // An empty list is never a real account set, so it must not wipe the device.
      if (accountIds.length === 0) return;
      const retained = new Set(accountIds);
      const accounts = await store.readAccountSyncStates();
      const purgedAccountIds: string[] = [];
      for (const account of accounts) {
        if (retained.has(account.accountId)) continue;
        accountPurgeEpochs.set(
          account.accountId,
          (accountPurgeEpochs.get(account.accountId) ?? 0) + 1,
        );
        beginAccountPurge(account.accountId);
        stopSyncLane(account.accountId);
        idleCatchUpGates.delete(account.accountId);
        forgetRemoteSearches(account.accountId);
        try {
          await store.purgeAccount(account.accountId);
          purgedAccountIds.push(account.accountId);
        } finally {
          endAccountPurge(account.accountId);
        }
      }
      if (purgedAccountIds.length > 0) {
        await queries.refreshAccounts(purgedAccountIds);
      }
    },
    inspect() {
      return store.inspect();
    },
    async getSyncFreshness() {
      const [inboxes, accounts] = await Promise.all([
        store.readInboxFreshness(),
        store.readAccountSyncStates(),
      ]);
      const nowMs = runtime.nowMs();
      return inboxes.map((inbox) => {
        const account = accounts.find(
          (item) => item.accountId === inbox.accountId,
        );
        const gate = idleCatchUpGates.get(inbox.accountId);
        const syncing = gate && gate.generation === account?.generation;
        const streams: Array<{
          streamId: string;
          checkpoint: string | null;
          retryAtMs?: number;
        }> = [...(account?.streams ?? [])];
        // A new scope has no stored stream until its bootstrap finishes.
        for (const scopeId of syncing
          ? gate.activeBootstrapScopes.keys()
          : []) {
          if (!streams.some((stream) => stream.streamId === scopeId)) {
            streams.push({ streamId: scopeId, checkpoint: null });
          }
        }
        let streamsPaused = 0;
        let oldestStreamCaughtUpAgeMs: number | null = null;
        let oldestPausedStreamCaughtUpAgeMs: number | null = null;
        for (const stream of streams) {
          const pending = syncing
            ? gate.pendingStreamDeferrals.get(stream.streamId)
            : undefined;
          const paused =
            (stream.retryAtMs ?? 0) > nowMs ||
            (pending?.checkpoint === stream.checkpoint &&
              streamWakeTime(pending.schedule) > nowMs);
          if (paused) streamsPaused++;
          if (!syncing) continue;
          const caughtUpAtMs =
            gate.streamCaughtUpAtMs.get(stream.streamId) ?? gate.createdAtMs;
          const ageMs = Math.max(0, nowMs - caughtUpAtMs);
          if (paused)
            oldestPausedStreamCaughtUpAgeMs = Math.max(
              oldestPausedStreamCaughtUpAgeMs ?? 0,
              ageMs,
            );
          if (gate.streamPriorities.get(stream.streamId) !== "low")
            oldestStreamCaughtUpAgeMs = Math.max(
              oldestStreamCaughtUpAgeMs ?? 0,
              ageMs,
            );
        }
        return {
          provider: inbox.provider,
          connection: inbox.connection,
          newestInboxMessageAgeMs:
            inbox.newestInboxMessageAtMs === null
              ? null
              : Math.max(0, nowMs - inbox.newestInboxMessageAtMs),
          streams: streams.length,
          streamsBehind: syncing
            ? streams.filter((stream) =>
                gate.streamBacklogPages.has(stream.streamId),
              ).length
            : 0,
          streamsPaused,
          oldestStreamCaughtUpAgeMs,
          oldestPausedStreamCaughtUpAgeMs,
        };
      });
    },
    async runUntil(deadlineMs, signal) {
      if (signal?.aborted || runtime.nowMs() >= deadlineMs) return;
      const pressure = await runtime.storagePressure();
      if (!pressure) {
        evictedForCurrentPressure = false;
      } else if (!evictedForCurrentPressure) {
        const { evictedBodies } = await store.evictReplaceableContent();
        evictedForCurrentPressure = true;
        if (evictedBodies > 0) await queries.refreshAll();
      }
      if (!readOnlyClaimsReleased) {
        await store.releaseReadOnlyClaims({ ownerId });
        readOnlyClaimsReleased = true;
      }
      let lanesStarted = false;
      while (runtime.nowMs() < deadlineMs) {
        await yieldToHost();
        if (signal?.aborted || runtime.nowMs() >= deadlineMs) return;
        // A backlog that never drains, like a broad search paging through the
        // whole mailbox, must not keep new mail from syncing.
        if (!lanesStarted) {
          lanesStarted = true;
          await startSyncLanes();
          // Lane failures from an earlier run surface here too, since a busy
          // queue may never reach the idle path that reports them.
          reportSyncLaneErrors();
          if (signal?.aborted || runtime.nowMs() >= deadlineMs) return;
        }
        const generationBeforeClaim = wakeGeneration;
        const work = await store.claimWork({
          ownerId,
          nowMs: runtime.nowMs(),
          leaseMs: 30_000,
        });
        if (!work) {
          await startSyncLanes();
          if (signal?.aborted || runtime.nowMs() >= deadlineMs) return;
          // Batches stay short and claimable work is checked between them,
          // so a large backlog never delays commands or sync.
          const contacts = await store.indexContactBacklog();
          const { remaining } = await store.indexSearchBacklog();
          if (contacts.remaining || remaining) continue;
          if (await waitForSyncLanes(deadlineMs, signal, generationBeforeClaim))
            continue;
          return;
        }
        if (work.kind === "command") {
          const result = await executor.execute({
            operation: work.operation,
            attemptId: work.attemptId,
            signal: signal ?? new AbortController().signal,
          });
          const settled = await store.settleAttempt({
            attemptId: work.attemptId,
            operation: work.operation,
            result,
          });
          if (settled.status === "committed") noteSettledMessages(result);
          if (
            settled.status !== "stale" &&
            result.status === "not_dispatched" &&
            result.reason === "blocked_auth"
          ) {
            await noteConnection(work.operation.key.accountId, "blocked_auth");
          }
          await queries.refreshAccount(work.operation.key.accountId);
          continue;
        }
        if (work.kind === "inspect") {
          const result = await executor.inspect({
            operation: work.operation,
            receiptId: work.receiptId,
            signal: signal ?? new AbortController().signal,
          });
          const settled = await store.settleAttempt({
            attemptId: work.attemptId,
            operation: work.operation,
            result,
          });
          if (settled.status === "committed") noteSettledMessages(result);
          if (
            settled.status !== "stale" &&
            result.status === "not_dispatched" &&
            result.reason === "blocked_auth"
          ) {
            await noteConnection(work.operation.key.accountId, "blocked_auth");
          }
          await queries.refreshAccount(work.operation.key.accountId);
          continue;
        }
        if (work.kind === "prepare") {
          const membership = await source.readConversationMembership({
            session: work.session,
            requestId: work.resolutionId,
            signal: signal ?? new AbortController().signal,
            conversation: work.conversation,
            resolutionId: work.resolutionId,
            page: work.page,
            pageSize: 100,
          });
          if (membership.status !== "ok") {
            await store.deferPreparation({
              accountId: work.accountId,
              commandId: work.commandId,
              attemptId: work.attemptId,
              nextAttemptAtMs:
                membership.status === "paused"
                  ? runtime.nowMs() + membership.retryAfterMs
                  : runtime.nowMs() + 60_000,
            });
            await noteConnection(work.accountId, membership.status);
            continue;
          }
          if (membership.value.status === "not_found") {
            await store.failPreparation({
              accountId: work.accountId,
              commandId: work.commandId,
              attemptId: work.attemptId,
              session: work.session,
              code: "conversation_not_found",
            });
            await queries.refreshAccount(work.accountId);
            continue;
          }
          if (
            membership.value.status === "unsupported" ||
            membership.value.status === "restart_required"
          ) {
            if (membership.value.status === "unsupported") {
              await store.failPreparation({
                accountId: work.accountId,
                commandId: work.commandId,
                attemptId: work.attemptId,
                session: work.session,
                code: "membership_unsupported",
              });
              await queries.refreshAccount(work.accountId);
            } else {
              await store.deferPreparation({
                accountId: work.accountId,
                commandId: work.commandId,
                attemptId: work.attemptId,
                nextAttemptAtMs: runtime.nowMs() + 1000,
              });
            }
            continue;
          }
          if (membership.value.status === "page") {
            const prepared = await store.applyPreparationPage({
              accountId: work.accountId,
              commandId: work.commandId,
              attemptId: work.attemptId,
              session: work.session,
              previousPage: work.page,
              page: membership.value.page,
            });
            if (
              prepared.status !== "stale" &&
              !membership.value.page.nextPage
            ) {
              await store.finishPreparation({
                accountId: work.accountId,
                commandId: work.commandId,
              });
            }
          }
          await queries.refreshAccount(work.accountId);
          continue;
        }
        if (work.kind === "hydrate") {
          if (!work.keys[0]) {
            await store.completeJob({
              jobId: work.jobId,
              attemptId: work.attemptId,
            });
            continue;
          }
          const hydrated = await source
            .hydrate({
              session: work.session,
              requestId: work.jobId,
              signal: signal ?? new AbortController().signal,
              keys: work.keys,
              purpose: work.purpose,
            })
            .catch(async (error) => {
              updateSearchHydration(work.keys, "error");
              await queries.refreshAccounts(
                work.keys.map((key) => key.accountId),
              );
              throw error;
            });
          if (hydrated.status === "ok") {
            await store.applyHydration({
              session: work.session,
              requestId: work.jobId,
              attemptId: work.attemptId,
              changes: hydrated.value.changes,
              bodies: hydrated.value.bodies,
            });
            const unavailableKeys = hydrated.value.unresolved
              .filter((item) => item.reason === "unavailable")
              .map((item) => item.key);
            updateSearchHydration(
              work.keys.filter(
                (key) =>
                  !unavailableKeys.some(
                    (unavailable) =>
                      unavailable.accountId === key.accountId &&
                      unavailable.messageId === key.messageId,
                  ),
              ),
              "ready",
            );
            updateSearchHydration(unavailableKeys, "error");
            await queries.refreshAccounts(
              work.keys.map((key) => key.accountId),
            );
            for (const jobId of work.jobIds ?? [work.jobId])
              await store.completeJob({ jobId, attemptId: work.attemptId });
          } else if (
            hydrated.status === "blocked_auth" ||
            hydrated.reason === "unavailable"
          ) {
            updateSearchHydration(work.keys, "error");
            await queries.refreshAccounts(
              work.keys.map((key) => key.accountId),
            );
          }
          continue;
        }
        if (work.kind === "search") {
          const searchKey = remoteSearchKey(work.accountId, work.predicate);
          const purgeEpochBeforeSearch =
            accountPurgeEpochs.get(work.accountId) ?? 0;
          const initialSearch = remoteSearches.get(searchKey);
          const expectedSearchId = initialSearch?.id ?? null;
          const isCurrentSearch = () => {
            const current = remoteSearches.get(searchKey);
            if (!current) return false;
            if (
              (accountPurgeEpochs.get(work.accountId) ?? 0) !==
              purgeEpochBeforeSearch
            ) {
              return false;
            }
            if (expectedSearchId !== null && current.id !== expectedSearchId) {
              return false;
            }
            return (
              current.state.status === "searching" &&
              current.state.pendingPage === work.page
            );
          };
          const searched = await source
            .search({
              session: work.session,
              requestId: work.jobId,
              signal: signal ?? new AbortController().signal,
              predicate: work.predicate,
              page: work.page,
              pageSize: 50,
            })
            .catch(async (error) => {
              if (isCurrentSearch()) {
                const current = remoteSearches.get(searchKey);
                if (current) current.state = { status: "failed" };
              }
              await store.completeJob({
                jobId: work.jobId,
                attemptId: work.attemptId,
              });
              await queries.refreshAccount(work.accountId);
              throw error;
            });
          const current = isCurrentSearch()
            ? remoteSearches.get(searchKey)
            : undefined;
          const failed =
            searched.status === "blocked_auth" ||
            (searched.status === "paused" && searched.reason === "unavailable");
          if (current && failed) current.state = { status: "failed" };
          if (failed)
            await store.completeJob({
              jobId: work.jobId,
              attemptId: work.attemptId,
            });
          if (searched.status === "ok" && current) {
            for (const key of searched.value.matches)
              current.hydration.set(key.messageId, "loading");
            if (searched.value.matches.length > 0) {
              await store
                .enqueueHydration({
                  keys: searched.value.matches,
                  purpose: "body",
                })
                .catch(async (error) => {
                  if (isCurrentSearch()) {
                    const active = remoteSearches.get(searchKey);
                    if (active) active.state = { status: "failed" };
                  }
                  await store.completeJob({
                    jobId: work.jobId,
                    attemptId: work.attemptId,
                  });
                  await queries.refreshAccount(work.accountId);
                  throw error;
                });
            }
          }
          if (
            searched.status !== "paused" &&
            searched.status !== "blocked_auth"
          ) {
            await store.completeJob({
              jobId: work.jobId,
              attemptId: work.attemptId,
            });
            const targetSearchId =
              expectedSearchId ??
              (isCurrentSearch()
                ? (remoteSearches.get(searchKey)?.id ?? null)
                : null);
            if (targetSearchId !== null) {
              settleRemoteSearchPage({
                accountId: work.accountId,
                predicate: work.predicate,
                expectedSearchId: targetSearchId,
                page: work.page,
                nextPage:
                  searched.status === "ok" ? searched.value.nextPage : null,
              });
            }
          }
          await queries.refreshAccount(work.accountId);
          continue;
        }
        const readFence = openChangeRead();
        try {
          const changes = await source.readChanges({
            session: work.session,
            requestId: work.jobId,
            position: work.position,
            pageSize: 50,
            signal: signal ?? new AbortController().signal,
          });
          if (changes.status === "page") {
            const page = withoutMessagesSettledSince(changes.page, readFence);
            const applied = await store.applySyncPage({
              page,
              ownerId,
              bodies: page.bodies,
            });
            if (applied.status === "committed") {
              await queries.refreshAccount(
                work.session.accountId,
                changedConversationScope(page.changes, page.bodies),
              );
              await noteConnection(work.session.accountId, "ok");
              notifySyncPageCommitted(page);
            }
          } else if (changes.status === "reset_required") {
            await ingestBootstrap({
              session: work.session,
              from: work.position,
              deadlineMs,
              signal,
              requestId: `${work.jobId}-reset`,
              scopeId: changes.scopeId,
            });
          } else {
            const gate = idleCatchUpGates.get(work.session.accountId);
            const priority = recordMissingFolderPriority(
              gate?.generation === work.session.generation ? gate : undefined,
              work.position.streamId,
              changes,
            );
            await noteConnection(
              work.session.accountId,
              changes.status,
              priority,
            );
          }
        } finally {
          closeChangeRead(readFence);
        }
      }
    },
    async close() {
      closed = true;
      const lanes = [...syncLaneStates.entries()].map(([accountId, state]) => {
        const done = state.status === "running" ? state.done : undefined;
        stopSyncLane(accountId);
        return done;
      });
      await Promise.allSettled(lanes);
      queries.closeAll();
      await store.close();
    },
  };

  // Provider search fetches one page per page the user has scrolled to, so a
  // broad term never pages through the whole mailbox in the background.
  function requestRemoteSearchPages(
    query: ConversationQuery,
    wantedPages: number,
  ) {
    for (const accountId of query.accountIds) {
      for (const predicate of extractTextPredicates(query.predicate)) {
        const key = remoteSearchKey(accountId, predicate);
        const search = remoteSearches.get(key);
        if (
          !search ||
          search.state.status === "failed" ||
          [...search.hydration.values()].includes("error")
        ) {
          const created: RemoteSearch = {
            id: ++nextRemoteSearchId,
            accountId,
            predicate,
            wantedPages,
            fetchedPages: 0,
            state: { status: "idle", nextPage: null },
            hydration: new Map(),
          };
          remoteSearches.set(key, created);
          enqueueRemoteSearchPage(created, null);
          continue;
        }
        search.wantedPages = Math.max(search.wantedPages, wantedPages);
        continueRemoteSearch(search);
      }
    }
  }

  function settleRemoteSearchPage(input: {
    accountId: string;
    predicate: MailPredicate;
    expectedSearchId: number;
    page: string | null;
    nextPage: string | null;
  }) {
    const key = remoteSearchKey(input.accountId, input.predicate);
    const search = remoteSearches.get(key);
    // A page no view is waiting on, like one queued before a restart or purge,
    // ends there instead of continuing into or settling a newer search.
    if (
      !search ||
      search.id !== input.expectedSearchId ||
      search.state.status !== "searching" ||
      search.state.pendingPage !== input.page
    ) {
      return;
    }
    search.fetchedPages += 1;
    search.state = { status: "idle", nextPage: input.nextPage };
    continueRemoteSearch(search);
  }

  function continueRemoteSearch(search: RemoteSearch) {
    if (
      search.state.status !== "idle" ||
      !search.state.nextPage ||
      search.fetchedPages >= search.wantedPages
    ) {
      return;
    }
    enqueueRemoteSearchPage(search, search.state.nextPage);
  }

  function enqueueRemoteSearchPage(search: RemoteSearch, page: string | null) {
    const key = remoteSearchKey(search.accountId, search.predicate);
    search.state = { status: "searching", pendingPage: page };
    store
      .enqueueSearch({
        accountId: search.accountId,
        predicate: search.predicate,
        page,
      })
      .catch(async () => {
        if (remoteSearches.get(key)?.id !== search.id) return;
        search.state = { status: "failed" };
        await queries.refreshAccount(search.accountId);
      });
  }

  function mailboxSearchStatus(
    query: ConversationQuery,
  ): MailboxView["searchStatus"] {
    const predicates = extractTextPredicates(query.predicate);
    if (!predicates.length) return;
    let loading = false;
    for (const accountId of query.accountIds) {
      for (const predicate of predicates) {
        const search = remoteSearches.get(
          remoteSearchKey(accountId, predicate),
        );
        if (!search) continue;
        if (
          search.state.status === "failed" ||
          [...search.hydration.values()].includes("error")
        ) {
          return "error";
        }
        if (search.state.status === "searching" || search.hydration.size) {
          loading = true;
        }
      }
    }
    return loading ? "loading" : "ready";
  }

  function updateSearchHydration(
    keys: MessageKey[],
    status: "ready" | "error",
  ) {
    for (const search of remoteSearches.values()) {
      if (!search.hydration.size) continue;
      for (const key of keys) {
        if (
          search.accountId !== key.accountId ||
          !search.hydration.has(key.messageId)
        )
          continue;
        if (status === "ready") search.hydration.delete(key.messageId);
        else search.hydration.set(key.messageId, "error");
      }
    }
  }

  function forgetRemoteSearches(accountId: string) {
    for (const [key, search] of remoteSearches) {
      if (search.accountId === accountId) remoteSearches.delete(key);
    }
  }

  async function ingestBootstrap(input: {
    session: { accountId: string; generation: string };
    from: {
      streamId: string;
      generation: string;
      checkpoint: string | null;
    };
    deadlineMs: number;
    signal?: AbortSignal;
    requestId: string;
    scopeId?: string;
    scope?: ScopeDescriptor;
  }) {
    const scopeId = input.scopeId ?? "primary";
    let scan = await store.readBootstrapScan({
      session: input.session,
      scopeId,
    });
    if (!scan) {
      const bootstrap = await source.beginBootstrap({
        session: input.session,
        requestId: input.requestId,
        signal: input.signal ?? new AbortController().signal,
        scope:
          input.scope ??
          (await resolveScope(input.session, scopeId, input.signal)),
        afterMs: null,
      });
      if (bootstrap.status !== "ok") {
        await noteConnection(input.session.accountId, bootstrap.status);
        return;
      }
      const started = await store.startBootstrapScan({
        session: input.session,
        scopeId,
        bootstrapId: bootstrap.value.bootstrapId,
        page: bootstrap.value.enumerationToken,
        from: input.from,
        catchUpFrom: bootstrap.value.catchUpFrom,
        nowMs: runtime.nowMs(),
      });
      if (started.status === "stale") return;
      await noteConnection(input.session.accountId, "ok");
      scan = {
        accountId: input.session.accountId,
        scopeId,
        bootstrapId: bootstrap.value.bootstrapId,
        page: bootstrap.value.enumerationToken,
        from: input.from,
        catchUpFrom: bootstrap.value.catchUpFrom,
        nextAttemptAtMs: null,
        errorCode: null,
      };
    }
    const nowMs = runtime.nowMs();
    if (scan.nextAttemptAtMs !== null && scan.nextAttemptAtMs > nowMs) {
      return;
    }
    let processedPages = 0;
    while (scan.page) {
      if (processedPages > 0) await yieldToHost();
      if (input.signal?.aborted) return;
      if (processedPages > 0 && runtime.nowMs() >= input.deadlineMs) return;
      if (processedPages >= MAX_BOOTSTRAP_PAGES_PER_RUN) return;
      const enumerated = await source.enumerate({
        session: input.session,
        requestId: `${input.requestId}-enum-${processedPages + 1}`,
        signal: input.signal ?? new AbortController().signal,
        bootstrapId: scan.bootstrapId,
        page: scan.page,
        pageSize: 50,
      });
      if (
        enumerated.status === "paused" ||
        enumerated.status === "blocked_auth"
      ) {
        const paused = enumerated.status === "paused";
        await store.deferBootstrapScan({
          session: input.session,
          scopeId: scan.scopeId,
          bootstrapId: scan.bootstrapId,
          page: scan.page,
          nextAttemptAtMs:
            runtime.nowMs() +
            (paused ? enumerated.retryAfterMs : idleCatchUpIntervalMs),
          errorCode: paused ? enumerated.reason : "blocked_auth",
        });
      }
      if (enumerated.status !== "ok") {
        await noteConnection(input.session.accountId, enumerated.status);
        break;
      }
      const catchUpFrom: SyncStreamPosition | null =
        enumerated.value.catchUpFrom ?? scan.catchUpFrom;
      const repeatedCursor = enumerated.value.nextPage === scan.page;
      const applied = await store.applyBootstrapPage({
        session: input.session,
        scopeId: enumerated.value.scopeId,
        bootstrapId: scan.bootstrapId,
        previousPage: scan.page,
        nextPage: enumerated.value.nextPage,
        from: scan.from,
        catchUpFrom,
        requestId: `${input.requestId}-enum-${processedPages + 1}`,
        changes: enumerated.value.changes,
        requiredHydration: enumerated.value.requiredHydration,
        bodies: enumerated.value.bodies,
        ownerId,
      });
      if (applied.status === "stale") break;
      processedPages += 1;
      if (repeatedCursor) {
        await store.deferBootstrapScan({
          session: input.session,
          scopeId: enumerated.value.scopeId,
          bootstrapId: scan.bootstrapId,
          page: scan.page,
          nextAttemptAtMs: runtime.nowMs() + NON_ADVANCING_BOOTSTRAP_RETRY_MS,
          errorCode: "non_advancing_cursor",
        });
        await noteConnection(input.session.accountId, "paused");
        break;
      }
      scan = {
        ...scan,
        scopeId: enumerated.value.scopeId,
        page: enumerated.value.nextPage,
        catchUpFrom,
        nextAttemptAtMs: null,
        errorCode: null,
      };
    }
    await queries.refreshAccount(input.session.accountId);
  }

  // Each account syncs in its own lane, so a slow account or a slow request
  // never holds up another account or the command loop. A lane outlives the
  // runUntil call that started it; later calls skip accounts already running.
  async function startSyncLanes() {
    const purgeEpochsBeforeRead = new Map(accountPurgeEpochs);
    const accounts = await store.readAccountSyncStates();
    for (const account of accounts) {
      const { accountId } = account;
      if (
        closed ||
        purgingAccountCounts.has(accountId) ||
        (accountPurgeEpochs.get(accountId) ?? 0) !==
          (purgeEpochsBeforeRead.get(accountId) ?? 0)
      ) {
        continue;
      }
      const existing = syncLaneStates.get(accountId);
      if (existing?.status === "running") continue;
      if (
        existing?.status === "backoff" &&
        existing.retryAtMs > runtime.nowMs()
      )
        continue;
      const previousDelayMs =
        existing?.status === "backoff" ? existing.delayMs : 0;
      const abort = new AbortController();
      const startedAtMs = runtime.nowMs();
      const laneId = ++nextSyncLaneId;
      let outcome: SyncLaneOutcome = "running";
      const timeout = setTimeout(() => {
        if (outcome !== "running") return;
        // Far more wall time than the timeout means the device slept or the
        // process was frozen mid-request. The lane restarts without a report
        // or backoff, since its connection is likely gone, not hung.
        outcome =
          runtime.nowMs() - startedAtMs > 2 * syncLaneTimeoutMs
            ? "slept"
            : "timed_out";
        abort.abort();
      }, syncLaneTimeoutMs);
      // The lane settles on abort even if a request ignores the signal.
      const aborted = new Promise<void>((resolve) => {
        abort.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      const deferralErrors: unknown[] = [];
      const isCurrentLane = () => {
        const current = syncLaneStates.get(accountId);
        return (
          !closed &&
          outcome !== "stopped" &&
          current?.status === "running" &&
          current.laneId === laneId
        );
      };
      const catchUp = catchUpAccount(
        account,
        abort.signal,
        deferralErrors,
      ).finally(() => {
        if (isCurrentLane()) syncLaneErrors.push(...deferralErrors);
      });
      const lane: Extract<SyncLaneState, { status: "running" }> = {
        status: "running",
        laneId,
        abort,
        stop() {
          outcome = "stopped";
          clearTimeout(timeout);
          abort.abort();
        },
        done: Promise.race([catchUp, aborted])
          .then(() => {
            if (!isCurrentLane()) return;
            if (outcome === "timed_out") {
              failSyncLane(
                accountId,
                previousDelayMs,
                new Error("Mail sync lane timed out"),
              );
            } else {
              syncLaneStates.delete(accountId);
            }
          })
          .catch((error: unknown) => {
            if (!isCurrentLane()) return;
            if (outcome === "slept") {
              syncLaneStates.delete(accountId);
              return;
            }
            failSyncLane(accountId, previousDelayMs, error);
          })
          .finally(() => {
            clearTimeout(timeout);
            const current = syncLaneStates.get(accountId);
            if (current?.status === "running" && current.laneId === laneId) {
              syncLaneStates.delete(accountId);
            }
          }),
      };
      syncLaneStates.set(accountId, lane);
    }
  }

  function failSyncLane(
    accountId: string,
    previousDelayMs: number,
    error: unknown,
  ) {
    const delayMs = Math.min(
      SYNC_LANE_RETRY_MAX_MS,
      previousDelayMs * 2 || SYNC_LANE_RETRY_MIN_MS,
    );
    syncLaneStates.set(accountId, {
      status: "backoff",
      retryAtMs: runtime.nowMs() + delayMs,
      delayMs,
    });
    syncLaneErrors.push(error);
  }

  function stopSyncLane(accountId: string) {
    const current = syncLaneStates.get(accountId);
    if (current?.status === "running") current.stop();
    syncLaneStates.delete(accountId);
  }

  /** Resolves true when new work woke the wait before the lanes finished. */
  async function waitForSyncLanes(
    deadlineMs: number,
    signal?: AbortSignal,
    generationBeforeClaim = wakeGeneration,
  ) {
    let woken = wakeGeneration !== generationBeforeClaim;
    const runningLanes = [...syncLaneStates.values()].filter(
      (state): state is Extract<SyncLaneState, { status: "running" }> =>
        state.status === "running",
    );
    if (!woken && runningLanes.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      let onWake: (() => void) | undefined;
      await Promise.race([
        Promise.allSettled(runningLanes.map((lane) => lane.done)),
        new Promise<void>((resolve) => {
          timer = setTimeout(
            resolve,
            Math.max(0, deadlineMs - runtime.nowMs()),
          );
          onAbort = resolve;
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
        new Promise<void>((resolve) => {
          onWake = () => {
            woken = true;
            resolve();
          };
          idleWakers.push(onWake);
        }),
      ]);
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      idleWakers = idleWakers.filter((wake) => wake !== onWake);
    }
    reportSyncLaneErrors();
    return woken && !signal?.aborted && runtime.nowMs() < deadlineMs;
  }

  // Wakes a run that is idle until its deadline, so work someone is waiting
  // on starts now rather than on the host's next run.
  function wakeIdleRun() {
    wakeGeneration += 1;
    for (const wake of idleWakers.splice(0)) wake();
  }

  // Reports lane failures to the host loop. Each failing account already
  // backs off on its own, so this is for visibility, not retry pacing.
  function reportSyncLaneErrors() {
    const errors = syncLaneErrors.splice(0);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, "Mail sync lanes failed");
    }
  }

  async function catchUpAccount(
    account: AccountSyncState,
    signal: AbortSignal,
    deferralErrors: unknown[],
  ) {
    let visitedStreams = 0;
    const session = {
      accountId: account.accountId,
      generation: account.generation,
    };
    const idleGate = idleCatchUpGateFor(account.accountId, account.generation);
    const shouldDiscoverScopes =
      idleGateDue(
        idleGate.nextScopeDiscoveryAtMs,
        runtime.nowMs(),
        Math.max(
          LOW_PRIORITY_CATCH_UP_INTERVAL_MS,
          BLOCKED_AUTH_RETRY_INTERVAL_MS,
        ),
      ) ||
      requestedSince(
        idleGate,
        idleGate.scopesDiscoveredAt,
        LOW_PRIORITY_REQUESTED_MIN_INTERVAL_MS,
      );
    if (shouldDiscoverScopes) {
      idleGate.scopesDiscoveredAt = checkStamp(idleGate);
    }
    const discoveryRequestCount = idleGate.requestCount;
    const discovery = shouldDiscoverScopes
      ? await discoverBootstrapScopes(session, signal)
      : undefined;
    if (signal.aborted) return;
    if (shouldDiscoverScopes && discovery) {
      const manualSyncArrived = idleGate.requestCount !== discoveryRequestCount;
      if (discovery.status === "blocked_auth" && manualSyncArrived) {
        idleGate.scopeDiscoveryBlockedAuth = false;
        idleGate.nextScopeDiscoveryAtMs = 0;
      } else {
        idleGate.scopeDiscoveryBlockedAuth =
          discovery.status === "blocked_auth";
        // A failed discovery retries on the normal clock, except blocked auth
        // which backs off until the user reconnects or triggers a manual sync.
        idleGate.nextScopeDiscoveryAtMs =
          runtime.nowMs() +
          (discovery.status === "ok"
            ? LOW_PRIORITY_CATCH_UP_INTERVAL_MS
            : discovery.status === "blocked_auth"
              ? BLOCKED_AUTH_RETRY_INTERVAL_MS
              : idleCatchUpIntervalMs);
      }
    }
    const discoveredScopes =
      discovery?.status === "ok" ? discovery.scopes : undefined;
    if (discoveredScopes) {
      // Keep the last known priority when discovery omits a missing folder.
      for (const scope of discoveredScopes) {
        idleGate.streamPriorities.set(scope.id, scope.priority ?? "high");
      }
      const coverageChanged = await store.registerSyncScopes({
        session,
        scopeIds: discoveredScopes.map((scope) => scope.id),
      });
      if (coverageChanged) await queries.refreshAccount(session.accountId);
    }
    const streamsById = new Map(
      account.streams.map((stream) => [stream.streamId, stream]),
    );
    for (const scope of discoveredScopes ?? []) {
      const deferred = idleGate.pendingStreamDeferrals.get(scope.id);
      if (deferred?.schedule.kind === "missing") {
        deferred.schedule = {
          kind: "retry",
          retryAtMs: deferred.schedule.retryAtMs,
        };
      }
      if (!streamsById.has(scope.id)) {
        idleGate.activeBootstrapScopes.set(scope.id, scope);
        streamsById.set(scope.id, {
          accountId: account.accountId,
          streamId: scope.id,
          generation: account.generation,
          checkpoint: null,
        });
      }
    }
    if (!shouldDiscoverScopes) {
      for (const scopeId of idleGate.activeBootstrapScopes.keys()) {
        if (!streamsById.has(scopeId)) {
          streamsById.set(scopeId, {
            accountId: account.accountId,
            streamId: scopeId,
            generation: account.generation,
            checkpoint: null,
          });
        }
      }
    }
    if (streamsById.size === 0) {
      await catchUpAssistantIfDue(idleGate, account, signal);
      return;
    }
    // Bootstraps alternate between system and custom folders. A mailbox can
    // have over a thousand custom folders, so the inbox must not wait behind
    // them all, and a huge inbox must not hold every custom folder back.
    const { bootstrapTurn } = idleGate;
    const isSystemStream = (stream: SyncStreamPosition) =>
      idleGate.streamPriorities.get(stream.streamId) === "high";
    const allStreams = [...streamsById.values()];
    const systemStreams = startingAt(
      allStreams.filter(isSystemStream),
      bootstrapTurn.nextSystemStreamId,
    );
    const customStreams = startingAt(
      allStreams.filter((stream) => !isSystemStream(stream)),
      bootstrapTurn.nextCustomStreamId,
    );
    const streams =
      bootstrapTurn.first === "system"
        ? [...systemStreams, ...customStreams]
        : [...customStreams, ...systemStreams];
    const dueStreams: typeof streams = [];
    const behindStreams: SyncStreamPosition[] = [];
    // Bootstrap scans share one slice per pass, so a mailbox with many
    // folders can't run the lane into its timeout before later folders get a
    // turn. Folders left over go first on the next pass.
    const bootstrapDeadlineMs = runtime.nowMs() + SYNC_LANE_BOOTSTRAP_SLICE_MS;
    let bootstrapStarted = false;
    bootstrapTurn.nextSystemStreamId = null;
    bootstrapTurn.nextCustomStreamId = null;
    const resumeNextPass = (stream: SyncStreamPosition) => {
      if (isSystemStream(stream)) {
        bootstrapTurn.nextSystemStreamId ??= stream.streamId;
      } else {
        bootstrapTurn.nextCustomStreamId ??= stream.streamId;
      }
    };
    const bootstrapSliceSpent = () =>
      bootstrapStarted && runtime.nowMs() >= bootstrapDeadlineMs;
    for (const stream of streams) {
      if (signal.aborted) return;
      const pendingDeferral = idleGate.pendingStreamDeferrals.get(
        stream.streamId,
      );
      if (pendingDeferral) {
        if (
          pendingDeferral.checkpoint === stream.checkpoint &&
          runtime.nowMs() < streamWakeTime(pendingDeferral.schedule)
        ) {
          if (pendingDeferral.state === "retry") {
            await persistStreamDeferral({
              idleGate,
              stream,
              schedule: pendingDeferral.schedule,
              errors: deferralErrors,
            });
          }
          continue;
        }
        idleGate.pendingStreamDeferrals.delete(stream.streamId);
      }
      // A scheduled or manual catch-up can advance the normal polling time,
      // but it must still wait for a provider-requested pause to expire.
      if (
        stream.retryAtMs !== undefined &&
        runtime.nowMs() < stream.retryAtMs
      ) {
        continue;
      }
      if (!stream.checkpoint && bootstrapSliceSpent()) {
        resumeNextPass(stream);
        continue;
      }
      if (visitedStreams > 0) await yieldToHost();
      visitedStreams += 1;
      const catchUpDue =
        idleGateDue(
          idleGate.nextStreamCatchUpAtMs.get(stream.streamId) ?? 0,
          runtime.nowMs(),
          streamCatchUpInterval(idleGate, stream.streamId),
        ) ||
        requestedSince(
          idleGate,
          idleGate.streamCheckedAt.get(stream.streamId),
          idleGate.streamPriorities.get(stream.streamId) === "low"
            ? LOW_PRIORITY_REQUESTED_MIN_INTERVAL_MS
            : 0,
        );
      if (
        !stream.checkpoint ||
        (await resumesBootstrap(idleGate, session, stream.streamId, catchUpDue))
      ) {
        if (bootstrapSliceSpent()) {
          resumeNextPass(stream);
          continue;
        }
        if (!bootstrapStarted) {
          bootstrapStarted = true;
          bootstrapTurn.first = isSystemStream(stream) ? "custom" : "system";
        }
        await ingestBootstrap({
          session,
          from: stream,
          deadlineMs: bootstrapDeadlineMs,
          signal,
          requestId: runtime.randomId(),
          scopeId: stream.streamId,
          scope: idleGate.activeBootstrapScopes.get(stream.streamId),
        });
        await rememberBootstrapContinuation(idleGate, session, stream.streamId);
        continue;
      }
      if (!catchUpDue) continue;
      idleGate.streamCheckedAt.set(stream.streamId, checkStamp(idleGate));
      dueStreams.push(stream);
    }
    // Turns only apply to bootstraps: new mail in system folders is read first.
    dueStreams.sort(
      (a, b) => Number(isSystemStream(b)) - Number(isSystemStream(a)),
    );
    const readBatch = source.readChangesBatch;
    if (readBatch && dueStreams.length > 1) {
      // One request per chunk shares the provider connection and lookups
      // that a request per folder would repeat.
      for (
        let offset = 0;
        offset < dueStreams.length;
        offset += MAX_CHANGES_BATCH_READS
      ) {
        if (offset > 0) await yieldToHost();
        if (signal.aborted) return;
        const chunk = dueStreams.slice(
          offset,
          offset + MAX_CHANGES_BATCH_READS,
        );
        const readFence = openChangeRead();
        try {
          const results = await readBatch({
            session,
            reads: chunk.map((stream) => ({
              requestId: runtime.randomId(),
              position: stream,
            })),
            pageSize: 50,
            signal,
          });
          if (results.length !== chunk.length) {
            throw new Error(
              "Changes batch returned the wrong number of results",
            );
          }
          for (const [index, stream] of chunk.entries()) {
            const changes = results[index] as SyncReadResult;
            // Applying a page holds the store, so let host reads in between.
            if (index > 0) await yieldToHost();
            const behind = await applyStreamChanges({
              session,
              idleGate,
              stream,
              changes,
              readFence,
              signal,
              deferralErrors,
            });
            if (behind) behindStreams.push(behind);
          }
        } finally {
          closeChangeRead(readFence);
        }
      }
    } else {
      for (const [index, stream] of dueStreams.entries()) {
        if (index > 0) await yieldToHost();
        if (signal.aborted) return;
        const readFence = openChangeRead();
        try {
          const changes = await source.readChanges({
            session,
            requestId: runtime.randomId(),
            position: stream,
            pageSize: 50,
            signal,
          });
          const behind = await applyStreamChanges({
            session,
            idleGate,
            stream,
            changes,
            readFence,
            signal,
            deferralErrors,
          });
          if (behind) behindStreams.push(behind);
        } finally {
          closeChangeRead(readFence);
        }
      }
    }
    // Every page read in this pass is applied first, so the newest page is
    // the latest state written and the replay after it only reads later state.
    for (const position of behindStreams) {
      if (signal.aborted) return;
      await yieldToHost();
      await ingestNewestPage(session, idleGate, position, signal);
    }
    await catchUpAssistantIfDue(idleGate, account, signal);
  }

  /** Resolves the stream's new position when it is far enough behind that its newest page should go in ahead of the replay. */
  async function applyStreamChanges({
    session,
    idleGate,
    stream,
    changes,
    readFence,
    signal,
    deferralErrors,
  }: {
    session: { accountId: string; generation: string };
    idleGate: IdleCatchUpGate;
    stream: AccountSyncState["streams"][number];
    changes: SyncReadResult;
    readFence: number;
    signal: AbortSignal;
    deferralErrors: unknown[];
  }): Promise<SyncStreamPosition | null> {
    // A stopped lane may have been replaced, and its late result must not
    // move the shared catch-up schedule.
    if (signal.aborted) return null;
    if (changes.status === "page") {
      const page = withoutMessagesSettledSince(changes.page, readFence);
      const applied = await store.applySyncPage({
        page,
        ownerId,
        bodies: page.bodies,
      });
      if (applied.status === "committed") {
        let backlogPages = 0;
        if (page.roundComplete) {
          idleGate.streamCaughtUpAtMs.set(stream.streamId, runtime.nowMs());
          idleGate.nextStreamCatchUpAtMs.set(
            stream.streamId,
            runtime.nowMs() + streamCatchUpInterval(idleGate, stream.streamId),
          );
          idleGate.streamBacklogPages.delete(stream.streamId);
          idleGate.newestPageIngested.delete(stream.streamId);
        } else {
          idleGate.nextStreamCatchUpAtMs.delete(stream.streamId);
          backlogPages =
            (idleGate.streamBacklogPages.get(stream.streamId) ?? 0) + 1;
          idleGate.streamBacklogPages.set(stream.streamId, backlogPages);
        }
        await queries.refreshAccount(
          session.accountId,
          changedConversationScope(page.changes, page.bodies),
        );
        await noteConnection(session.accountId, "ok");
        notifySyncPageCommitted(page);
        // Asked again on every later page until it lands, so a failed or
        // interrupted fetch is retried rather than waiting out the replay.
        return backlogPages >= NEWEST_PAGE_AFTER_BACKLOG_PAGES &&
          !idleGate.newestPageIngested.has(stream.streamId)
          ? page.to
          : null;
      } else {
        idleGate.nextStreamCatchUpAtMs.delete(stream.streamId);
      }
    } else if (changes.status === "reset_required") {
      // Unfinished pages resume through resumesBootstrap, so the gate
      // only slows a provider that keeps asking for a resync.
      idleGate.nextStreamCatchUpAtMs.set(
        stream.streamId,
        runtime.nowMs() + streamCatchUpInterval(idleGate, stream.streamId),
      );
      idleGate.streamBacklogPages.delete(stream.streamId);
      idleGate.newestPageIngested.delete(stream.streamId);
      const resetStream = { ...stream, streamId: changes.scopeId };
      await ingestBootstrap({
        session,
        from: resetStream,
        deadlineMs: runtime.nowMs() + SYNC_LANE_BOOTSTRAP_SLICE_MS,
        signal,
        requestId: runtime.randomId(),
        scopeId: changes.scopeId,
      });
      await rememberBootstrapContinuation(idleGate, session, changes.scopeId);
    } else {
      const nowMs = runtime.nowMs();
      const priority = recordMissingFolderPriority(
        idleGate,
        stream.streamId,
        changes,
      );
      if (changes.status === "paused" && changes.retryAfterMs > 0) {
        const retryAtMs = nowMs + changes.retryAfterMs;
        await persistStreamDeferral({
          idleGate,
          stream,
          schedule:
            priority === "low"
              ? {
                  kind: "missing",
                  retryAtMs,
                  probeAtMs: Math.max(
                    nowMs + MISSING_SCOPE_PROBE_MS,
                    retryAtMs,
                  ),
                }
              : { kind: "retry", retryAtMs },
          errors: deferralErrors,
        });
        if (signal.aborted) return null;
      }
      idleGate.nextStreamCatchUpAtMs.set(
        stream.streamId,
        nowMs + streamCatchUpInterval(idleGate, stream.streamId),
      );
      await noteConnection(session.accountId, changes.status, priority);
    }
    return null;
  }

  async function persistStreamDeferral({
    idleGate,
    stream,
    schedule,
    errors,
  }: {
    idleGate: IdleCatchUpGate;
    stream: AccountSyncState["streams"][number];
    schedule: StreamSchedule;
    errors: unknown[];
  }) {
    const deferral: StreamDeferral = {
      checkpoint: stream.checkpoint,
      schedule,
      state: "writing",
    };
    idleGate.pendingStreamDeferrals.set(stream.streamId, deferral);
    try {
      await store.deferSyncStream({
        accountId: stream.accountId,
        position: stream,
        retryAtMs: schedule.retryAtMs,
      });
      deferral.state = "stored";
    } catch (error) {
      // Keep the deadline in memory until SQLite accepts the write. A local
      // write failure should not discard the other results from this batch.
      deferral.state = "retry";
      errors.push(error);
    }
  }

  // Lists the stream's newest messages the way a bootstrap's first page does
  // and applies them at the stream's current checkpoint, which stays put, so
  // the replay still covers every older change behind them.
  async function ingestNewestPage(
    session: { accountId: string; generation: string },
    idleGate: IdleCatchUpGate,
    position: SyncStreamPosition,
    signal: AbortSignal,
  ) {
    const requestId = runtime.randomId();
    const readFence = openChangeRead();
    try {
      const bootstrap = await source.beginBootstrap({
        session,
        requestId,
        signal,
        scope: await resolveScope(session, position.streamId, signal),
        afterMs: null,
      });
      if (bootstrap.status !== "ok") {
        await noteConnection(session.accountId, bootstrap.status);
        return;
      }
      const newest = await source.enumerate({
        session,
        requestId: `${requestId}-newest`,
        signal,
        bootstrapId: bootstrap.value.bootstrapId,
        page: bootstrap.value.enumerationToken,
        pageSize: 50,
      });
      if (newest.status !== "ok") {
        await noteConnection(session.accountId, newest.status);
        return;
      }
      const page = withoutMessagesSettledSince(
        {
          session,
          requestId,
          from: position,
          to: position,
          changes: newest.value.changes,
          requiredHydration: newest.value.requiredHydration,
          bodies: newest.value.bodies,
          roundComplete: false,
        },
        readFence,
      );
      const applied = await store.applySyncPage({
        page,
        ownerId,
        bodies: page.bodies,
      });
      if (applied.status === "committed") {
        // A stopped lane may have been replaced, and its late result must not
        // mark a newer backlog as already shown.
        if (!signal.aborted) idleGate.newestPageIngested.add(position.streamId);
        await queries.refreshAccount(
          session.accountId,
          changedConversationScope(page.changes, page.bodies),
        );
      }
    } finally {
      closeChangeRead(readFence);
    }
  }

  function noteSettledMessages(result: ExecutionResult) {
    if (result.status !== "confirmed") return;
    settledCommandCount += 1;
    const keys = [
      ...result.targets
        .filter((target) => target.outcome === "applied")
        .map((target) => target.key),
      ...result.observations.flatMap(changedMessageKey),
    ];
    for (const key of keys) {
      messagesSettledAt.set(messageKeyId(key), settledCommandCount);
    }
  }

  function openChangeRead() {
    const fence = settledCommandCount;
    openChangeReads.set(fence, (openChangeReads.get(fence) ?? 0) + 1);
    return fence;
  }

  function closeChangeRead(fence: number) {
    const remaining = (openChangeReads.get(fence) ?? 1) - 1;
    if (remaining > 0) openChangeReads.set(fence, remaining);
    else openChangeReads.delete(fence);
    // Only a read that started before a settle can still carry its stale state.
    const oldestOpenFence = Math.min(...openChangeReads.keys());
    for (const [id, settledAt] of messagesSettledAt) {
      if (settledAt <= oldestOpenFence) messagesSettledAt.delete(id);
    }
  }

  function withoutMessagesSettledSince(page: SyncPage, fence: number) {
    const changes = page.changes.filter((change) =>
      changedMessageKey(change).every(
        (key) => (messagesSettledAt.get(messageKeyId(key)) ?? 0) <= fence,
      ),
    );
    return changes.length === page.changes.length ? page : { ...page, changes };
  }

  function idleCatchUpGateFor(accountId: string, generation: string) {
    const existing = idleCatchUpGates.get(accountId);
    if (existing?.generation === generation) return existing;
    const created: IdleCatchUpGate = {
      activeBootstrapScopes: new Map(),
      createdAtMs: runtime.nowMs(),
      generation,
      streamPriorities: new Map(),
      nextAssistantCatchUpAtMs: 0,
      bootstrapTurn: {
        first: "system",
        nextSystemStreamId: null,
        nextCustomStreamId: null,
      },
      nextScopeDiscoveryAtMs: 0,
      scopeDiscoveryBlockedAuth: false,
      nextStreamCatchUpAtMs: new Map(),
      pendingStreamDeferrals: new Map(),
      requestCount: 0,
      scopesDiscoveredAt: null,
      streamBacklogPages: new Map(),
      streamCaughtUpAtMs: new Map(),
      streamCheckedAt: new Map(),
      newestPageIngested: new Set(),
    };
    idleCatchUpGates.set(accountId, created);
    return created;
  }

  function streamCatchUpInterval(idleGate: IdleCatchUpGate, streamId: string) {
    return idleGate.streamPriorities.get(streamId) === "low"
      ? LOW_PRIORITY_CATCH_UP_INTERVAL_MS
      : idleCatchUpIntervalMs;
  }

  // Requests are counted rather than applied to deadlines, so a request that
  // lands while a check is in flight survives that check finishing, and
  // repeated requests cannot pull a check in below its minimum interval.
  function requestCatchUp(idleGate: IdleCatchUpGate) {
    idleGate.requestCount += 1;
    idleGate.nextAssistantCatchUpAtMs = 0;
    if (idleGate.scopeDiscoveryBlockedAuth) {
      idleGate.scopeDiscoveryBlockedAuth = false;
      idleGate.nextScopeDiscoveryAtMs = 0;
    }
  }

  function checkStamp(idleGate: IdleCatchUpGate): CheckStamp {
    return { atMs: runtime.nowMs(), requestCount: idleGate.requestCount };
  }

  function requestedSince(
    idleGate: IdleCatchUpGate,
    checked: CheckStamp | null | undefined,
    minIntervalMs: number,
  ) {
    return (
      checked != null &&
      idleGate.requestCount > checked.requestCount &&
      runtime.nowMs() - checked.atMs >= minIntervalMs
    );
  }

  async function rememberBootstrapContinuation(
    idleGate: IdleCatchUpGate,
    session: { accountId: string; generation: string },
    scopeId: string,
  ) {
    const scan = await store.readBootstrapScan({ session, scopeId });
    // A deferred scan stays active so it resumes when its retry time comes,
    // not at the next scope discovery.
    if (scan?.page) {
      if (!idleGate.activeBootstrapScopes.has(scopeId)) {
        idleGate.activeBootstrapScopes.set(scopeId, {
          id: scopeId,
          kind: "account",
          folderId: null,
        });
      }
      return;
    }
    idleGate.activeBootstrapScopes.delete(scopeId);
  }

  // A resync keeps the stream's old checkpoint until its bootstrap finishes,
  // so unfinished pages resume here instead of through another resync. A scan
  // this engine didn't start, such as one left by a restart, is picked up when
  // the stream's catch-up comes due.
  async function resumesBootstrap(
    idleGate: IdleCatchUpGate,
    session: { accountId: string; generation: string },
    scopeId: string,
    catchUpDue: boolean,
  ) {
    if (!catchUpDue && !idleGate.activeBootstrapScopes.has(scopeId)) {
      return false;
    }
    const scan = await store.readBootstrapScan({ session, scopeId });
    if (scan?.page) return true;
    idleGate.activeBootstrapScopes.delete(scopeId);
    return false;
  }

  async function discoverBootstrapScopes(
    session: { accountId: string; generation: string },
    signal?: AbortSignal,
  ): Promise<
    | { status: "ok"; scopes: ScopeDescriptor[] }
    | { status: "blocked_auth" | "paused" }
  > {
    const discovered = await source.discoverScopes({
      session,
      requestId: "bootstrap-scopes",
      signal: signal ?? new AbortController().signal,
      page: null,
    });
    if (discovered.status === "ok" && discovered.value.scopes.length > 0) {
      return { status: "ok", scopes: discovered.value.scopes };
    }
    if (discovered.status !== "ok") {
      await noteConnection(session.accountId, discovered.status);
      return {
        status:
          discovered.status === "blocked_auth" ? "blocked_auth" : "paused",
      };
    }
    return {
      status: "ok",
      scopes: [{ id: "primary", kind: "account", folderId: null }],
    };
  }

  async function catchUpAssistantIfDue(
    idleGate: IdleCatchUpGate,
    account: Pick<
      AccountSyncState,
      "accountId" | "generation" | "assistantCursor"
    >,
    signal?: AbortSignal,
  ) {
    if (
      signal?.aborted ||
      !idleGateDue(
        idleGate.nextAssistantCatchUpAtMs,
        runtime.nowMs(),
        Math.max(idleCatchUpIntervalMs, BLOCKED_AUTH_RETRY_INTERVAL_MS),
      )
    ) {
      return;
    }
    const requestCountBeforeRead = idleGate.requestCount;
    const outcome = await catchUpAssistant(account, signal);
    if (signal?.aborted) return;
    if (
      outcome === "advanced" ||
      idleGate.requestCount !== requestCountBeforeRead
    ) {
      idleGate.nextAssistantCatchUpAtMs = 0;
    } else if (outcome === "blocked_auth") {
      idleGate.nextAssistantCatchUpAtMs =
        runtime.nowMs() + BLOCKED_AUTH_RETRY_INTERVAL_MS;
    } else {
      idleGate.nextAssistantCatchUpAtMs =
        runtime.nowMs() + idleCatchUpIntervalMs;
    }
  }

  async function catchUpAssistant(
    account: Pick<
      AccountSyncState,
      "accountId" | "generation" | "assistantCursor"
    >,
    signal?: AbortSignal,
  ): Promise<"advanced" | "caught_up" | "paused" | "blocked_auth"> {
    if (!assistant) return "caught_up";
    const session = {
      accountId: account.accountId,
      generation: account.generation,
    };
    const page = await assistant.read({
      session,
      cursor: account?.assistantCursor ?? null,
      signal: signal ?? new AbortController().signal,
    });
    if (signal?.aborted) return "paused";
    if (page.status !== "ok") {
      if (page.status === "blocked_auth") {
        await noteConnection(account.accountId, "blocked_auth");
        return "blocked_auth";
      }
      return "paused";
    }
    await store.applyAssistantEntries({
      accountId: session.accountId,
      cursor: page.page.nextCursor,
      entries: page.page.entries.map((entry) => ({
        id: entry.id,
        revision: entry.revision,
        messageId: entry.messageId,
        conversationId: entry.conversationId,
        kind: entry.kind,
        payload: entry.payload,
      })),
    });
    await queries.refreshAccount(account.accountId);
    return page.page.nextCursor !== (account.assistantCursor ?? null)
      ? "advanced"
      : "caught_up";
  }

  async function resolveScope(
    session: { accountId: string; generation: string },
    scopeId: string,
    signal?: AbortSignal,
  ): Promise<ScopeDescriptor> {
    const discovered = await source.discoverScopes({
      session,
      requestId: `scope-${scopeId}`,
      signal: signal ?? new AbortController().signal,
      page: null,
    });
    if (discovered.status === "ok") {
      const match = discovered.value.scopes.find(
        (scope) => scope.id === scopeId,
      );
      if (match) return match;
    }
    return {
      id: scopeId,
      kind: "account",
      folderId: null,
    };
  }

  function notifySyncPageCommitted(page: SyncPage) {
    try {
      input.onSyncPageCommitted?.(page);
    } catch {
      // Optional host side effects must not interrupt committed sync.
    }
  }

  async function noteConnection(
    accountId: string,
    status: string,
    missingFolderPriority?: ScopeDescriptor["priority"],
  ) {
    if (missingFolderPriority === "low") return;
    const connection = CONNECTION_BY_SOURCE_STATUS[status];
    if (!connection) return;
    if (await store.recordConnection({ accountId, connection })) {
      await queries.refreshAccount(accountId);
    }
  }
}

const CONNECTION_BY_SOURCE_STATUS: Partial<
  Record<string, "ready" | "offline" | "blocked_auth">
> = {
  blocked_auth: "blocked_auth",
  paused: "offline",
  ok: "ready",
  page: "ready",
};

type SyncLaneOutcome = "running" | "stopped" | "timed_out" | "slept";

type SyncLaneState =
  | {
      status: "running";
      laneId: number;
      abort: AbortController;
      done: Promise<void>;
      stop(): void;
    }
  | {
      status: "backoff";
      retryAtMs: number;
      delayMs: number;
    };

type IdleCatchUpGate = {
  activeBootstrapScopes: Map<string, ScopeDescriptor>;
  createdAtMs: number;
  generation: string;
  streamPriorities: Map<string, "low" | "high">;
  nextAssistantCatchUpAtMs: number;
  bootstrapTurn: {
    first: "system" | "custom";
    nextSystemStreamId: string | null;
    nextCustomStreamId: string | null;
  };
  nextScopeDiscoveryAtMs: number;
  scopeDiscoveryBlockedAuth: boolean;
  nextStreamCatchUpAtMs: Map<string, number>;
  pendingStreamDeferrals: Map<string, StreamDeferral>;
  requestCount: number;
  scopesDiscoveredAt: CheckStamp | null;
  streamBacklogPages: Map<string, number>;
  /** When each stream last finished a round with nothing left to read. */
  streamCaughtUpAtMs: Map<string, number>;
  streamCheckedAt: Map<string, CheckStamp>;
  /** Streams whose current backlog already has its newest page in. */
  newestPageIngested: Set<string>;
};

type CheckStamp = { atMs: number; requestCount: number };

type StreamSchedule =
  | { kind: "retry"; retryAtMs: number }
  | { kind: "missing"; retryAtMs: number; probeAtMs: number };

function recordMissingFolderPriority(
  gate: IdleCatchUpGate | undefined,
  streamId: string,
  changes: SyncReadResult,
) {
  if (changes.status !== "paused" || !changes.missingScopePriority) return;
  const known = gate?.streamPriorities.get(streamId);
  // Discovery can omit a saved folder after restart. Keep provider evidence
  // for freshness too, without downgrading a known system folder.
  if (known === "high" || changes.missingScopePriority === "unknown")
    return known;
  gate?.streamPriorities.set(streamId, changes.missingScopePriority);
  return changes.missingScopePriority;
}

function startingAt(
  streams: AccountSyncState["streams"],
  streamId: string | null,
) {
  const start = streams.findIndex((stream) => stream.streamId === streamId);
  return start > 0
    ? [...streams.slice(start), ...streams.slice(0, start)]
    : streams;
}

function streamWakeTime(schedule: StreamSchedule) {
  return schedule.kind === "missing" ? schedule.probeAtMs : schedule.retryAtMs;
}

type StreamDeferral = {
  checkpoint: string | null;
  schedule: StreamSchedule;
  state: "writing" | "stored" | "retry";
};

function idleGateDue(nextAtMs: number, nowMs: number, intervalMs: number) {
  return nextAtMs <= nowMs || nextAtMs - nowMs > intervalMs;
}

type RemoteSearchState =
  | { status: "searching"; pendingPage: string | null }
  | { status: "idle"; nextPage: string | null }
  | { status: "failed" };

type RemoteSearch = {
  id: number;
  accountId: string;
  predicate: MailPredicate;
  wantedPages: number;
  fetchedPages: number;
  state: RemoteSearchState;
  hydration: Map<string, "loading" | "error">;
};

function remoteSearchKey(accountId: string, predicate: MailPredicate) {
  return `${accountId}:${JSON.stringify(predicate)}`;
}

function normalizePageCount(pageCount: number | undefined) {
  if (!pageCount || !Number.isFinite(pageCount)) return 1;
  return Math.min(MAX_MAILBOX_WINDOW_PAGES, Math.max(1, Math.floor(pageCount)));
}

export function createHostRuntime(
  overrides?: Partial<HostRuntime>,
): HostRuntime {
  return {
    nowMs: overrides?.nowMs ?? (() => Date.now()),
    randomId: overrides?.randomId ?? defaultRandomId,
    sha256: overrides?.sha256 ?? webCryptoSha256,
    storagePressure: overrides?.storagePressure ?? (() => false),
  };
}

function defaultRandomId(): string {
  const cryptoObj = globalThis.crypto;
  if (typeof cryptoObj?.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  throw new Error(
    "HostRuntime.randomId is required when crypto.randomUUID is unavailable",
  );
}

function changedConversationScope(
  changes: readonly ProviderChange[],
  bodies?: readonly { key: MessageKey }[],
): { conversationIds: ReadonlySet<string> } | undefined {
  const conversationIds = new Set<string>();
  const coveredMessageIds = new Set<string>();
  for (const change of changes) {
    if (change.kind !== "message_patch" || !change.reference.conversationId) {
      return;
    }
    conversationIds.add(change.reference.conversationId);
    coveredMessageIds.add(change.key.messageId);
  }
  if (bodies) {
    for (const body of bodies) {
      if (!coveredMessageIds.has(body.key.messageId)) return;
    }
  }
  return { conversationIds };
}

function changedMessageKey(change: ProviderChange): MessageKey[] {
  return change.kind === "message_patch" ||
    change.kind === "removed_from_scope" ||
    change.kind === "message_deleted"
    ? [change.key]
    : [];
}

function messageKeyId(key: MessageKey) {
  return `${key.accountId}\0${key.messageId}`;
}

/**
 * Lets queued host work run between store transactions. Synchronous SQLite
 * drivers otherwise keep every read (opening a conversation) waiting until a
 * whole run of sync pages and jobs finishes.
 */
function yieldToHost() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

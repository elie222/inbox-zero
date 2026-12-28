import {
  mailboxSignalClose,
  mailboxSignalRetry,
} from "./mailbox-signal-policy";

const INITIAL_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;
const ACCOUNT_RESCAN_MS = 5000;
// The server sends heartbeats every 25s. A socket can silently stall across sleep.
const SIGNAL_SILENCE_MS = 60_000;
const CHANGE_EVENT_LINES = new Set(["event: mailbox-change", "event: ready"]);

export function consumeMailboxSignalBuffer(buffer: string) {
  const events = buffer.split("\n\n");
  const rest = events.pop() ?? "";
  // Every (re)connect sends `ready`; changes while disconnected are not
  // replayed, so treat it as a change to catch up immediately.
  const changed = events.some((event) =>
    event.split("\n").some((line) => CHANGE_EVENT_LINES.has(line.trim())),
  );
  return { rest, changed };
}

export async function followMailboxSignal(input: {
  origin: string;
  accountId: string;
  cookieHeader: (url: string) => Promise<string> | string;
  signal: AbortSignal;
  onChange: () => void;
  fetchImpl?: typeof fetch;
}) {
  const fetchImpl = input.fetchImpl ?? fetch;
  const url = new URL("/api/mail-stream", input.origin);
  url.searchParams.set("emailAccountId", input.accountId);
  let retryMs = INITIAL_RETRY_MS;
  while (!input.signal.aborted) {
    const connection = new AbortController();
    const signal = AbortSignal.any([input.signal, connection.signal]);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let outcome: "closed" | "failed" | "aborted";
    try {
      // The cookie broker cannot cancel a lookup. Retrying it on a stream
      // timeout would leave one more request pending on every attempt.
      const cookie = await cookieFor(
        input.cookieHeader,
        url.toString(),
        input.signal,
      );
      signal.throwIfAborted();
      timeout = setTimeout(() => connection.abort(), SIGNAL_SILENCE_MS);
      const activeMs = await readMailboxSignal({
        url,
        cookie,
        signal,
        fetchImpl,
        onChange: input.onChange,
        onActivity: () => timeout?.refresh(),
      });
      outcome = mailboxSignalClose(activeMs);
    } catch (error) {
      outcome =
        error instanceof Error && error.name === "AbortError"
          ? "aborted"
          : "failed";
    } finally {
      clearTimeout(timeout);
    }
    const retry = mailboxSignalRetry({
      stopped: input.signal.aborted,
      timedOut: connection.signal.aborted,
      outcome,
    });
    if (retry === "stop") return;
    const waitMs = retry === "backoff" ? retryMs : INITIAL_RETRY_MS;
    retryMs =
      retry === "backoff"
        ? Math.min(retryMs * 2, MAX_RETRY_MS)
        : INITIAL_RETRY_MS;
    await abortableDelay(waitMs, input.signal);
  }
}

type AccountFollowSlot =
  | {
      kind: "active";
      controller: AbortController;
      abortChild: () => void;
    }
  | {
      kind: "stopping";
      controller: AbortController;
      abortChild: () => void;
      restartWhenStopped: boolean;
    };

export async function watchMailboxSignals(input: {
  readAccountIds: () => Promise<string[]>;
  follow: (
    accountId: string,
    signal: AbortSignal,
    onChange: () => void,
  ) => Promise<void>;
  onChange: (accountId: string) => Promise<void> | void;
  signal: AbortSignal;
  rescanMs?: number;
}) {
  const slots = new Map<string, AccountFollowSlot>();
  const follows = new Set<Promise<void>>();
  const changes = new Set<Promise<void>>();
  let watcherPhase: "running" | "stopping" = "running";

  function launchAccountFollow(accountId: string) {
    if (watcherPhase !== "running" || input.signal.aborted) return;
    const controller = new AbortController();
    const abortChild = () => controller.abort();
    input.signal.addEventListener("abort", abortChild, { once: true });
    slots.set(accountId, { kind: "active", controller, abortChild });
    track(
      follows,
      Promise.resolve()
        .then(() =>
          input.follow(accountId, controller.signal, () => {
            const pending = input.onChange(accountId);
            if (pending instanceof Promise) track(changes, pending);
          }),
        )
        .finally(() => {
          input.signal.removeEventListener("abort", abortChild);
          const current = slots.get(accountId);
          if (current?.controller !== controller) return;
          slots.delete(accountId);
          if (
            current.kind === "stopping" &&
            current.restartWhenStopped &&
            watcherPhase === "running" &&
            !input.signal.aborted
          ) {
            launchAccountFollow(accountId);
          }
        }),
    );
  }

  try {
    while (!input.signal.aborted) {
      let accountIds: string[];
      try {
        accountIds = await input.readAccountIds();
      } catch {
        await abortableDelay(input.rescanMs ?? ACCOUNT_RESCAN_MS, input.signal);
        continue;
      }
      if (input.signal.aborted) break;
      const wanted = new Set(accountIds);
      for (const [accountId, slot] of slots) {
        if (wanted.has(accountId)) {
          if (slot.kind === "stopping") slot.restartWhenStopped = true;
          continue;
        }
        if (slot.kind === "active") {
          slots.set(accountId, {
            kind: "stopping",
            controller: slot.controller,
            abortChild: slot.abortChild,
            restartWhenStopped: false,
          });
          slot.controller.abort();
        } else {
          slot.restartWhenStopped = false;
        }
      }
      for (const accountId of wanted) {
        if (slots.has(accountId)) continue;
        launchAccountFollow(accountId);
      }
      await abortableDelay(input.rescanMs ?? ACCOUNT_RESCAN_MS, input.signal);
    }
  } finally {
    watcherPhase = "stopping";
    for (const slot of slots.values()) slot.controller.abort();
    // Followers can still emit a sync while they unwind. Drain that after
    // the followers themselves so close does not race the engine.
    await Promise.allSettled(follows);
    await Promise.allSettled(changes);
  }
}

async function readMailboxSignal(input: {
  url: URL;
  cookie: string;
  signal: AbortSignal;
  fetchImpl: typeof fetch;
  onChange: () => void;
  onActivity: () => void;
}) {
  const response = await input.fetchImpl(input.url, {
    headers: {
      accept: "text/event-stream",
      ...(input.cookie ? { cookie: input.cookie } : {}),
    },
    signal: input.signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`mailbox signal failed (${response.status})`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let activeSince: number | undefined;
  try {
    while (!input.signal.aborted) {
      const { done, value } = await reader.read();
      if (done || input.signal.aborted) break;
      input.onActivity();
      buffer += decoder.decode(value, { stream: true });
      const consumed = consumeMailboxSignalBuffer(buffer);
      buffer = consumed.rest;
      if (consumed.changed) {
        activeSince ??= performance.now();
        input.onChange();
      }
    }
    return activeSince === undefined ? 0 : performance.now() - activeSince;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function cookieFor(
  cookieHeader: (url: string) => Promise<string> | string,
  url: string,
  signal: AbortSignal,
) {
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => cookieHeader(url))
      .then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
  });
}

function abortableDelay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function track(work: Set<Promise<void>>, pending: Promise<unknown>) {
  const settled = pending.then(
    () => undefined,
    () => undefined,
  );
  work.add(settled);
  settled.finally(() => {
    work.delete(settled);
  });
}

function abortError() {
  return new DOMException("The operation was aborted", "AbortError");
}

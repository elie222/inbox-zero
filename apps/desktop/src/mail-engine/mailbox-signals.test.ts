import { describe, expect, it, vi } from "vitest";
import {
  consumeMailboxSignalBuffer,
  followMailboxSignal,
  watchMailboxSignals,
} from "./mailbox-signals";

describe("mailbox change signals", () => {
  it("reads a mailbox-change event split across chunks", () => {
    const first = consumeMailboxSignalBuffer(
      "event: heartbeat\ndata: {}\n\nevent: mail",
    );
    expect(first.changed).toBe(false);
    const second = consumeMailboxSignalBuffer(
      `${first.rest}box-change\ndata: {}\n\n`,
    );
    expect(second).toEqual({ rest: "", changed: true });
  });

  it("catches up on every (re)connect because missed changes are not replayed", () => {
    expect(consumeMailboxSignalBuffer("event: ready\ndata: {}\n\n")).toEqual({
      rest: "",
      changed: true,
    });
  });

  it("resets the silence timer on heartbeats and catches up after a stalled stream", async () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const onChange = vi.fn();
    const encoder = new TextEncoder();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    let attempts = 0;
    const following = followMailboxSignal({
      origin: "https://mail.example",
      accountId: "acc-1",
      cookieHeader: () => "",
      signal: parent.signal,
      onChange,
      fetchImpl: async (_url, init) => {
        attempts++;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              init?.signal?.addEventListener("abort", () =>
                controller.error(new DOMException("Aborted", "AbortError")),
              );
              if (attempts === 2) {
                controller.enqueue(
                  encoder.encode("event: ready\ndata: {}\n\n"),
                );
              }
            },
          }),
        );
      },
    });
    try {
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(25_000);
        stream.enqueue(encoder.encode("event: heartbeat\ndata: {}\n\n"));
      }
      await vi.advanceTimersByTimeAsync(59_000);
      expect(attempts).toBe(1);
      expect(onChange).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      expect(attempts).toBe(2);
      expect(onChange).toHaveBeenCalledOnce();
      parent.abort();
      await following;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      parent.abort();
      await following;
      vi.useRealTimers();
    }
  });

  it("does not duplicate a pending cookie lookup and can stop while waiting", async () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const cookieHeader = vi.fn(() => new Promise<string>(() => {}));
    const fetchImpl = vi.fn();
    const following = followMailboxSignal({
      origin: "https://mail.example",
      accountId: "acc-1",
      cookieHeader,
      signal: parent.signal,
      onChange: vi.fn(),
      fetchImpl,
    });
    try {
      await vi.advanceTimersByTimeAsync(180_000);
      expect(cookieHeader).toHaveBeenCalledOnce();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      parent.abort();
      await following;
      vi.useRealTimers();
    }
  });

  it.each([
    ["heartbeat", "closes"],
    ["heartbeat", "fails"],
    ["ready", "closes"],
    ["ready", "fails"],
  ])("keeps backing off when a stream sends %s then immediately %s", async (event, outcome) => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const chunk = new TextEncoder().encode(`event: ${event}\ndata: {}\n\n`);
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(chunk);
            },
            pull(controller) {
              if (outcome === "closes") controller.close();
              else controller.error(new Error("Connection dropped"));
            },
          }),
        ),
    );
    const following = followMailboxSignal({
      origin: "https://mail.example",
      accountId: "acc-1",
      cookieHeader: () => "",
      signal: parent.signal,
      onChange: vi.fn(),
      fetchImpl,
    });
    try {
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      parent.abort();
      await following;
      vi.useRealTimers();
    }
  });

  it("resets backoff after a healthy stream rotates", async () => {
    vi.useFakeTimers();
    const parent = new AbortController();
    const encoder = new TextEncoder();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const fetchImpl = vi
      .fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                stream = controller;
                controller.enqueue(encoder.encode("event: ready\n\n"));
              },
            }),
          ),
      )
      .mockRejectedValueOnce(new Error("Offline"));
    const following = followMailboxSignal({
      origin: "https://mail.example",
      accountId: "acc-1",
      cookieHeader: () => "",
      signal: parent.signal,
      onChange: vi.fn(),
      fetchImpl,
    });
    try {
      await vi.advanceTimersByTimeAsync(1000);
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(25_000);
        stream.enqueue(encoder.encode("event: heartbeat\n\n"));
      }
      stream.close();
      await vi.advanceTimersByTimeAsync(1000);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      // Only the failure after rotation exposes the stored retry delay.
      stream.close();
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchImpl).toHaveBeenCalledTimes(4);
    } finally {
      parent.abort();
      stream?.error(new Error("Stopped"));
      await following;
      vi.useRealTimers();
    }
  });

  it("ignores heartbeats and other accounts' event names", () => {
    expect(
      consumeMailboxSignalBuffer("event: heartbeat\ndata: {}\n\n").changed,
    ).toBe(false);
  });

  it("follows the stream and reports a change without message content", async () => {
    const changes: string[] = [];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode("event: heartbeat\ndata: {}\n\n"));
        controller.enqueue(
          encoder.encode('event: mailbox-change\ndata: {"secret":"nope"}\n\n'),
        );
      },
    });
    const controller = new AbortController();
    await followMailboxSignal({
      origin: "https://mail.example",
      accountId: "account-1",
      cookieHeader: async () => "session=1",
      signal: controller.signal,
      onChange: () => {
        changes.push("account-1");
        controller.abort();
      },
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe(
          "https://mail.example/api/mail-stream?emailAccountId=account-1",
        );
        expect(new Headers(init?.headers).get("cookie")).toBe("session=1");
        return new Response(stream, { status: 200 });
      },
    });
    expect(changes).toEqual(["account-1"]);
  });

  it("asks the engine to catch up known accounts and stops when one leaves", async () => {
    const parent = new AbortController();
    const followed: string[] = [];
    const synced: string[] = [];
    let listed = 0;
    const done = watchMailboxSignals({
      readAccountIds: async () => {
        listed += 1;
        return listed === 1 ? ["acc-1"] : [];
      },
      follow: async (accountId, signal, onChange) => {
        followed.push(accountId);
        onChange();
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else
            signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      onChange: async (accountId) => {
        synced.push(accountId);
      },
      signal: parent.signal,
      rescanMs: 0,
    });

    await vi.waitFor(() => expect(synced).toEqual(["acc-1"]));
    await vi.waitFor(() => expect(followed).toEqual(["acc-1"]));
    parent.abort();
    await done;
  });

  it("waits for follower cleanup and in-flight sync before resolving", async () => {
    const parent = new AbortController();
    let releaseFollow: () => void = () => undefined;
    let releaseSync: () => void = () => undefined;
    const followCleanup = new Promise<void>((resolve) => {
      releaseFollow = resolve;
    });
    const sync = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    let started = false;
    const done = watchMailboxSignals({
      readAccountIds: async () => ["acc-1"],
      follow: async (_accountId, signal, onChange) => {
        started = true;
        onChange();
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else
            signal.addEventListener("abort", () => resolve(), { once: true });
        });
        await followCleanup;
      },
      onChange: () => sync,
      signal: parent.signal,
      rescanMs: 60_000,
    });

    await vi.waitFor(() => expect(started).toBe(true));
    parent.abort();
    let settled = false;
    const watching = done.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    releaseFollow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    releaseSync();
    await watching;
    expect(settled).toBe(true);
  });

  it("does not start a follower if the parent signal aborts while readAccountIds is in flight", async () => {
    const parent = new AbortController();
    let releaseRead!: (ids: string[]) => void;
    const follow = vi.fn(async () => {});

    const done = watchMailboxSignals({
      readAccountIds: () =>
        new Promise<string[]>((resolve) => {
          releaseRead = resolve;
        }),
      follow,
      onChange: vi.fn(),
      signal: parent.signal,
      rescanMs: 0,
    });

    parent.abort();
    releaseRead(["acc-1"]);
    await done;

    expect(follow).not.toHaveBeenCalled();
  });

  it("waits for an unwinding follower to finish before starting a replacement for the same account", async () => {
    const parent = new AbortController();
    let scan = 0;
    let liveFollowers = 0;
    let maxConcurrentFollowers = 0;
    let releaseFirstUnwind!: () => void;
    const firstUnwind = new Promise<void>((resolve) => {
      releaseFirstUnwind = resolve;
    });
    let followStarts = 0;

    const done = watchMailboxSignals({
      readAccountIds: async () => {
        scan += 1;
        if (scan === 1) return ["acc-1"];
        if (scan === 2) return [];
        return ["acc-1"];
      },
      follow: async (_accountId, signal) => {
        const instance = ++followStarts;
        liveFollowers += 1;
        maxConcurrentFollowers = Math.max(
          maxConcurrentFollowers,
          liveFollowers,
        );
        try {
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else
              signal.addEventListener("abort", () => resolve(), { once: true });
          });
          if (instance === 1) await firstUnwind;
        } finally {
          liveFollowers -= 1;
        }
      },
      onChange: vi.fn(),
      signal: parent.signal,
      rescanMs: 0,
    });

    try {
      await vi.waitFor(() => expect(scan).toBeGreaterThanOrEqual(3));
      expect(followStarts).toBe(1);
      expect(maxConcurrentFollowers).toBe(1);

      releaseFirstUnwind();
      await vi.waitFor(() => expect(followStarts).toBe(2));
      expect(maxConcurrentFollowers).toBe(1);
    } finally {
      releaseFirstUnwind();
      parent.abort();
      await done;
    }
  });

  it("does not emit onChange when a buffered chunk resolves after abort", async () => {
    const controller = new AbortController();
    const onChange = vi.fn();
    let emitChunk!: () => void;

    const stream = new ReadableStream<Uint8Array>({
      pull(streamController) {
        return new Promise<void>((resolve) => {
          emitChunk = () => {
            streamController.enqueue(
              new TextEncoder().encode("event: mailbox-change\ndata: {}\n\n"),
            );
            resolve();
          };
        });
      },
    });

    const following = followMailboxSignal({
      origin: "https://mail.example",
      accountId: "account-1",
      cookieHeader: async () => "session=1",
      signal: controller.signal,
      onChange,
      fetchImpl: async () => new Response(stream, { status: 200 }),
    });

    await vi.waitFor(() => expect(emitChunk).toBeDefined());
    controller.abort();
    emitChunk();
    await following;

    expect(onChange).not.toHaveBeenCalled();
  });
});

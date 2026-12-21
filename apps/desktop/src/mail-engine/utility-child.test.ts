import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopMailOwner } from "./owner";
import {
  type ChildToMainMessage,
  createUtilityChildRuntime,
} from "./utility-child";

const createDesktopMailOwnerMock = vi.fn();

vi.mock("./owner", () => ({
  createDesktopMailOwner: (...args: unknown[]) =>
    createDesktopMailOwnerMock(...args),
}));

function makeFakeOwner() {
  const close = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const handleIpc = vi.fn().mockResolvedValue({ ok: true });
  const recover = vi.fn().mockResolvedValue(undefined);
  const syncFreshness = vi.fn().mockResolvedValue([]);
  const unsubscribes: Array<ReturnType<typeof vi.fn<() => void>>> = [];
  const subscribe = vi.fn(() => {
    const unsub = vi.fn<() => void>();
    unsubscribes.push(unsub);
    return unsub;
  });

  const owner: DesktopMailOwner = {
    handleIpc,
    subscribe,
    recover,
    syncFreshness,
    close,
  };

  return { owner, close, handleIpc, recover, subscribe, unsubscribes };
}

describe("utility child runtime lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("closes an owner created after close was requested during start", async () => {
    let resolveStart!: (owner: DesktopMailOwner) => void;
    createDesktopMailOwnerMock.mockReturnValueOnce(
      new Promise<DesktopMailOwner>((resolve) => {
        resolveStart = resolve;
      }),
    );

    const posted: ChildToMainMessage[] = [];
    const runtime = createUtilityChildRuntime((message) =>
      posted.push(message),
    );

    const startPromise = runtime.handle({
      type: "start",
      id: "start-1",
      databasePath: "mailbox.sqlite",
      origin: "https://app.example.com",
    });

    let closeFinished = false;
    const closePromise = runtime
      .handle({ type: "close", id: "close-1" })
      .then(() => {
        closeFinished = true;
      });

    await Promise.resolve();
    expect(closeFinished).toBe(false);

    const fake = makeFakeOwner();
    resolveStart(fake.owner);

    await Promise.all([startPromise, closePromise]);

    expect(fake.close).toHaveBeenCalledOnce();
    expect(closeFinished).toBe(true);
    expect(posted).toContainEqual({
      type: "reply",
      id: "close-1",
      status: "ok",
      result: null,
    });
    expect(posted).toContainEqual({
      type: "reply",
      id: "start-1",
      status: "error",
      message: "mail engine is closed",
    });
  });

  it("rejects duplicate start without creating a second owner", async () => {
    const fake = makeFakeOwner();
    createDesktopMailOwnerMock.mockResolvedValue(fake.owner);

    const posted: ChildToMainMessage[] = [];
    const runtime = createUtilityChildRuntime((message) =>
      posted.push(message),
    );

    await runtime.handle({
      type: "start",
      id: "start-1",
      databasePath: "mailbox.sqlite",
      origin: "https://app.example.com",
    });
    await runtime.handle({
      type: "start",
      id: "start-2",
      databasePath: "mailbox.sqlite",
      origin: "https://app.example.com",
    });

    expect(createDesktopMailOwnerMock).toHaveBeenCalledOnce();
    expect(posted).toContainEqual({
      type: "reply",
      id: "start-2",
      status: "error",
      message: "mail engine is already started",
    });
  });

  it("rejects subscribe and ipc while owner.close is in flight", async () => {
    const fake = makeFakeOwner();
    let releaseClose!: () => void;
    fake.close.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseClose = resolve;
      }),
    );
    createDesktopMailOwnerMock.mockResolvedValueOnce(fake.owner);

    const posted: ChildToMainMessage[] = [];
    const runtime = createUtilityChildRuntime((message) =>
      posted.push(message),
    );

    await runtime.handle({
      type: "start",
      id: "start-1",
      databasePath: "mailbox.sqlite",
      origin: "https://app.example.com",
    });

    const closePromise = runtime.handle({ type: "close", id: "close-1" });

    await runtime.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      payload: {},
    });
    await runtime.handle({
      type: "ipc",
      id: "ipc-1",
      payload: { method: "ping" },
    });

    expect(fake.subscribe).not.toHaveBeenCalled();
    expect(fake.handleIpc).not.toHaveBeenCalled();
    expect(posted).toContainEqual({
      type: "reply",
      id: "ipc-1",
      status: "error",
      message: "mail engine is closed",
    });

    releaseClose();
    await closePromise;
  });

  it("unsubscribes the previous subscription when reusing a subscriptionId", async () => {
    const fake = makeFakeOwner();
    createDesktopMailOwnerMock.mockResolvedValueOnce(fake.owner);

    const runtime = createUtilityChildRuntime(vi.fn());
    await runtime.handle({
      type: "start",
      id: "start-1",
      databasePath: "mailbox.sqlite",
      origin: "https://app.example.com",
    });

    await runtime.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      payload: { first: true },
    });
    await runtime.handle({
      type: "subscribe",
      subscriptionId: "sub-1",
      payload: { second: true },
    });

    expect(fake.unsubscribes[0]).toHaveBeenCalledOnce();
    expect(fake.unsubscribes[1]).not.toHaveBeenCalled();

    await runtime.handle({ type: "close", id: "close-1" });
    expect(fake.unsubscribes[1]).toHaveBeenCalledOnce();
  });
});

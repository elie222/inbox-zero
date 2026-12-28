import { afterAll, expect, it, vi } from "vitest";
import "./preload";

const { expose, invoke, listen, Row } = vi.hoisted(() => {
  const listen = vi.fn();
  class Row {
    closest(selector: string) {
      return selector === "[data-account-id]" ? this : null;
    }
  }
  vi.stubGlobal("window", { addEventListener: listen });
  vi.stubGlobal("Element", Row);
  return {
    expose: vi.fn(),
    invoke: vi.fn().mockResolvedValue(true),
    listen,
    Row,
  };
});

vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: expose },
  ipcRenderer: { on: vi.fn(), invoke },
}));

const desktop = expose.mock.calls[0][1];
const handlers = new Map(listen.mock.calls.map(([name, fn]) => [name, fn]));
const dispatch = (type: string, overrides = {}) =>
  handlers.get(type)({
    pointerId: 1,
    button: 0,
    isTrusted: true,
    target: new Row(),
    clientX: 10,
    clientY: 0,
    ...overrides,
  });

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("allows one check for a stall and one for settlement, even after a long drag and save", async () => {
  vi.useFakeTimers();
  expect(desktop.beginAccountReorder()).toBeNull();
  dispatch("pointerdown");
  vi.advanceTimersByTime(61_000);
  dispatch("pointermove", { clientX: 120 });
  dispatch("pointerup", { clientX: 120 });
  const refresh = desktop.beginAccountReorder();
  expect(desktop.beginAccountReorder()).toBeNull();
  vi.advanceTimersByTime(10_000);
  await expect(refresh()).resolves.toBe(true);
  vi.advanceTimersByTime(55_000);
  await expect(refresh()).resolves.toBe(true);
  await expect(refresh()).resolves.toBe(false);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("denies synthetic gestures, plain clicks, cancelled drags and unclaimed drops", () => {
  vi.useFakeTimers();
  for (const invalid of [
    { isTrusted: false },
    { target: null },
    { button: 2 },
  ]) {
    dispatch("pointerdown", invalid);
    dispatch("pointermove", { clientX: 120 });
    dispatch("pointerup");
    expect(desktop.beginAccountReorder()).toBeNull();
  }
  dispatch("pointerdown");
  dispatch("pointermove", { clientX: 120, isTrusted: false });
  dispatch("pointerup");
  expect(desktop.beginAccountReorder()).toBeNull();
  dispatch("pointerdown");
  dispatch("pointermove", { clientX: 120 });
  dispatch("pointercancel");
  dispatch("pointerup");
  expect(desktop.beginAccountReorder()).toBeNull();
  dispatch("pointerdown");
  dispatch("pointermove", { clientX: 120 });
  dispatch("pointerup");
  vi.advanceTimersByTime(1);
  expect(desktop.beginAccountReorder()).toBeNull();
});

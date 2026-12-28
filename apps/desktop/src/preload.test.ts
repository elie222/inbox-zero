import { afterAll, expect, it, vi } from "vitest";
import "./preload";

const { expose, invoke, listen, Row } = vi.hoisted(() => {
  const listen = vi.fn();
  class Row {
    parentElement: { children: object[] } = { children: [this, {}] };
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
const row = new Row();
const dispatch = (type: string, overrides = {}) =>
  handlers.get(type)({
    pointerId: 1,
    button: 0,
    isTrusted: true,
    target: row,
    clientX: 10,
    clientY: 0,
    ...overrides,
  });

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("admits a changed drop once even after a long drag", async () => {
  vi.useFakeTimers();
  expect(desktop.beginAccountReorder()).toBeNull();
  dispatch("pointerdown");
  vi.advanceTimersByTime(61_000);
  dispatch("pointermove", { clientX: 120 });
  row.parentElement.children.reverse();
  dispatch("pointerup", { clientX: 120 });
  await expect(desktop.beginAccountReorder()).resolves.toBe(true);
  expect(desktop.beginAccountReorder()).toBeNull();
  expect(invoke).toHaveBeenCalledExactlyOnceWith(
    "desktop:observe-account-save",
  );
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
  expect(desktop.beginAccountReorder()).toBeNull();
  dispatch("pointerdown");
  dispatch("pointermove", { clientX: 120 });
  row.parentElement.children.reverse();
  dispatch("keydown", { key: "Escape" });
  dispatch("pointerup");
  expect(desktop.beginAccountReorder()).toBeNull();
  dispatch("pointerdown");
  dispatch("pointermove", { clientX: 120 });
  row.parentElement.children.reverse();
  dispatch("pointerup");
  vi.advanceTimersByTime(1);
  expect(desktop.beginAccountReorder()).toBeNull();
});

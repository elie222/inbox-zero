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
const press = listen.mock.calls.find(([type]) => type === "pointerdown")?.[1];

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("bounds account refreshes to real presses on account rows", async () => {
  vi.useFakeTimers();
  await expect(desktop.refreshAccountOrder()).resolves.toBe(false);
  press({ button: 0, isTrusted: false, target: new Row() });
  press({ button: 0, isTrusted: true, target: null });
  await expect(desktop.refreshAccountOrder()).resolves.toBe(false);
  expect(invoke).not.toHaveBeenCalled();
  press({ button: 0, isTrusted: true, target: new Row() });
  for (let i = 0; i < 4; i++)
    await expect(desktop.refreshAccountOrder()).resolves.toBe(true);
  await expect(desktop.refreshAccountOrder()).resolves.toBe(false);
  press({ button: 0, isTrusted: true, target: new Row() });
  vi.advanceTimersByTime(60_001);
  await expect(desktop.refreshAccountOrder()).resolves.toBe(false);
  expect(invoke).toHaveBeenCalledTimes(4);
});

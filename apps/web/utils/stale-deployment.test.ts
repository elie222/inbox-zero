// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NEXT_ACTION_NOT_FOUND_HEADER } from "next/dist/client/components/app-router-headers";
import { toast } from "sonner";
import { registerOpenComposer, runPendingReloads } from "./safe-reload";
import { installStaleDeploymentReload } from "./stale-deployment";
vi.mock("sonner", () => ({ toast: { info: vi.fn(), error: vi.fn() } }));

beforeEach(() => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("stale action response", () => {
  it("shows a persistent Reload toast on a visible tab and defers automatic reload until hidden", async () => {
    const response = createStaleActionResponse();
    const reload = vi.fn();
    stubWindow(response, reload);
    installStaleDeploymentReload();

    expect(await window.fetch("/action")).toBe(response);
    expect(reload).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      "App updated. Reload and try again.",
      expect.objectContaining({
        id: "stale-action-error",
        duration: Number.POSITIVE_INFINITY,
        action: expect.objectContaining({
          label: "Reload",
          onClick: expect.any(Function),
        }),
      }),
    );

    const toastOptions = vi.mocked(toast.error).mock.calls[0]?.[1] as {
      action: { onClick: () => void };
    };
    toastOptions.action.onClick();
    expect(reload).toHaveBeenCalledTimes(1);

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    runPendingReloads();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("reloads immediately on a hidden tab when no composer is open, and falls back to the Reload toast during cooldown", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const response = createStaleActionResponse();
    const reload = vi.fn();
    stubWindow(response, reload);
    installStaleDeploymentReload();

    expect(await window.fetch("/action")).toBe(response);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();

    // Second stale response during automatic cooldown shows the Reload toast
    // and keeps the manual Reload action working.
    await window.fetch("/action");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(
      "App updated. Reload and try again.",
      expect.objectContaining({
        id: "stale-action-error",
        duration: Number.POSITIVE_INFINITY,
        action: expect.objectContaining({
          label: "Reload",
          onClick: expect.any(Function),
        }),
      }),
    );

    const toastOptions = vi.mocked(toast.error).mock.calls[0]?.[1] as {
      action: { onClick: () => void };
    };
    toastOptions.action.onClick();
    expect(reload).toHaveBeenCalledTimes(2);

    // Drain the queued callback while this test's window stub is active so it
    // does not leak into subsequent tests.
    runPendingReloads();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("defers reload while a composer is open even on a hidden tab", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const response = createStaleActionResponse();
    const reload = vi.fn();
    stubWindow(response, reload);
    const close = registerOpenComposer();
    installStaleDeploymentReload();

    expect(await window.fetch("/action")).toBe(response);
    expect(reload).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      "App updated. Reload and try again.",
      expect.objectContaining({
        id: "stale-action-error",
        duration: Number.POSITIVE_INFINITY,
        action: expect.objectContaining({ label: "Reload" }),
      }),
    );

    close();
    runPendingReloads();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("leaves ordinary responses alone", async () => {
    const response = new Response("ok");
    const reload = vi.fn();
    stubWindow(response, reload);
    installStaleDeploymentReload();

    expect(await window.fetch("/action")).toBe(response);
    expect(reload).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});

function createStaleActionResponse() {
  return new Response("Action not found", {
    status: 404,
    headers: { [NEXT_ACTION_NOT_FOUND_HEADER]: "1" },
  });
}

function stubWindow(response: Response, reload: ReturnType<typeof vi.fn>) {
  vi.stubGlobal("window", {
    fetch: vi.fn().mockResolvedValue(response),
    location: { reload },
    sessionStorage: createStorage(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
}

function createStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

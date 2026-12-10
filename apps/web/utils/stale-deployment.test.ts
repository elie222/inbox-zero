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
  it("reloads immediately on a visible tab when no editor is active", async () => {
    const response = createStaleActionResponse();
    const reload = vi.fn();
    stubWindow(response, reload);
    installStaleDeploymentReload();

    expect(await window.fetch("/action")).toBe(response);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();

    // A second stale response within the automatic cooldown shows a persistent
    // toast with a manual Reload button that bypasses the loop guard.
    await window.fetch("/action");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(
      "App updated. Reload to complete this action.",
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
  });

  it("defers automatic reload and shows a Reload toast while a composer is open", async () => {
    const response = createStaleActionResponse();
    const reload = vi.fn();
    stubWindow(response, reload);
    const close = registerOpenComposer();
    installStaleDeploymentReload();

    expect(await window.fetch("/action")).toBe(response);
    expect(reload).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      "App updated. Reload to complete this action.",
      expect.objectContaining({
        id: "stale-action-error",
        duration: Number.POSITIVE_INFINITY,
        action: expect.objectContaining({ label: "Reload" }),
      }),
    );

    close();
    // Still visible, so deferred background reload waits until hidden.
    runPendingReloads();
    expect(reload).not.toHaveBeenCalled();

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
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

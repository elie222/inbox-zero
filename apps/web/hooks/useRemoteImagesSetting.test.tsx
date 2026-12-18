// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MailSettingsResponse } from "@/app/api/mail/settings/route";

const mocks = vi.hoisted(() => ({
  emailAccountId: "account-b",
  updateMailPreferencesAction: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: mocks.emailAccountId }),
  useOptionalAccount: () => ({ emailAccountId: mocks.emailAccountId }),
}));
vi.mock("@/utils/actions/mail-split", () => ({
  updateMailPreferencesAction: mocks.updateMailPreferencesAction,
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray) => strings.join(""),
  }),
}));

import { useRemoteImagesSetting } from "./useRemoteImagesSetting";
import { useUpdateRemoteImagesSetting } from "./useUpdateRemoteImagesSetting";

function settings(
  remoteImages: MailSettingsResponse["remoteImages"],
): MailSettingsResponse {
  return {
    layout: null,
    expandedPreview: false,
    bundleInbox: false,
    groupBySender: false,
    autoSummarize: true,
    instantReply: true,
    defaultSplitId: null,
    setup: "DONE",
    remoteImages,
    splits: [],
  };
}

function wrapper(fetcher: (...args: never[]) => unknown, cache = new Map()) {
  return ({ children }: { children: ReactNode }) => (
    <SWRConfig
      value={{
        fetcher,
        provider: () => cache,
        dedupingInterval: 0,
        shouldRetryOnError: false,
      }}
    >
      {children}
    </SWRConfig>
  );
}

beforeEach(() => {
  mocks.emailAccountId = "account-b";
  mocks.updateMailPreferencesAction.mockReset();
  mocks.toastError.mockReset();
});
afterEach(cleanup);

describe("useRemoteImagesSetting", () => {
  it("fetches the shown account's setting with that account's key", async () => {
    const fetcher = vi.fn().mockResolvedValue(settings("NEVER"));

    const { result } = renderHook(() => useRemoteImagesSetting(), {
      wrapper: wrapper(fetcher),
    });

    expect(result.current).toBeUndefined();
    await waitFor(() => expect(result.current).toBe("NEVER"));
    expect(fetcher).toHaveBeenCalledWith(["/api/mail/settings", "account-b"]);
  });

  it("ignores settings restored from storage until the network answers", async () => {
    // A snapshot from local storage fills the plain key with a stale Always.
    const cache = new Map();
    cache.set("/api/mail/settings", { data: settings("ALWAYS") });
    const response = Promise.withResolvers<MailSettingsResponse>();
    const fetcher = vi.fn(() => response.promise);

    const { result } = renderHook(() => useRemoteImagesSetting(), {
      wrapper: wrapper(fetcher, cache),
    });

    expect(result.current).toBeUndefined();
    await act(async () => response.resolve(settings("ASK")));
    await waitFor(() => expect(result.current).toBe("ASK"));
  });

  it("falls back to Always when the settings cannot load", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("offline"));

    const { result } = renderHook(() => useRemoteImagesSetting(), {
      wrapper: wrapper(fetcher),
    });

    await waitFor(() => expect(result.current).toBe("ALWAYS"));
  });
});

describe("useUpdateRemoteImagesSetting", () => {
  it("saves for the shown account and shows the new value", async () => {
    const fetcher = vi.fn().mockResolvedValue(settings("ALWAYS"));
    mocks.updateMailPreferencesAction.mockResolvedValue({ data: {} });

    const { result } = renderHook(
      () => ({
        setting: useRemoteImagesSetting(),
        update: useUpdateRemoteImagesSetting(),
      }),
      { wrapper: wrapper(fetcher) },
    );
    await waitFor(() => expect(result.current.setting).toBe("ALWAYS"));

    await act(async () => {
      await result.current.update("NEVER");
    });

    expect(mocks.updateMailPreferencesAction).toHaveBeenCalledWith(
      "account-b",
      { remoteImages: "NEVER" },
    );
    expect(result.current.setting).toBe("NEVER");
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("saves even before the settings have loaded, then fetches them", async () => {
    const first = Promise.withResolvers<MailSettingsResponse>();
    const fetcher = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(settings("NEVER"));
    mocks.updateMailPreferencesAction.mockResolvedValue({ data: {} });

    const { result } = renderHook(
      () => ({
        setting: useRemoteImagesSetting(),
        update: useUpdateRemoteImagesSetting(),
      }),
      { wrapper: wrapper(fetcher) },
    );
    expect(result.current.setting).toBeUndefined();

    await act(async () => {
      await result.current.update("NEVER");
    });

    expect(mocks.updateMailPreferencesAction).toHaveBeenCalledWith(
      "account-b",
      { remoteImages: "NEVER" },
    );
    await waitFor(() => expect(result.current.setting).toBe("NEVER"));
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("reports a failed save and keeps the old value", async () => {
    const fetcher = vi.fn().mockResolvedValue(settings("ALWAYS"));
    mocks.updateMailPreferencesAction.mockResolvedValue({
      serverError: "Couldn't save",
    });

    const { result } = renderHook(
      () => ({
        setting: useRemoteImagesSetting(),
        update: useUpdateRemoteImagesSetting(),
      }),
      { wrapper: wrapper(fetcher) },
    );
    await waitFor(() => expect(result.current.setting).toBe("ALWAYS"));

    await act(async () => {
      await result.current.update("NEVER");
    });

    expect(mocks.toastError).toHaveBeenCalledOnce();
    expect(result.current.setting).toBe("ALWAYS");
  });

  it("reports a save without an account", async () => {
    mocks.emailAccountId = "";
    const fetcher = vi.fn();

    const { result } = renderHook(() => useUpdateRemoteImagesSetting(), {
      wrapper: wrapper(fetcher),
    });
    await act(async () => {
      await result.current("NEVER");
    });

    expect(mocks.updateMailPreferencesAction).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith("Couldn't save that");
  });
});

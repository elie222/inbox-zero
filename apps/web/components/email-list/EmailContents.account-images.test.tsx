/** @vitest-environment jsdom */

import React from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: "light", resolvedTheme: "light" }),
}));
vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_BASE_URL: "https://app.example.com",
    NEXT_PUBLIC_IMAGE_PROXY_BASE_URL: "https://img.example.com/proxy",
    NEXT_PUBLIC_IMAGE_PROXY_USE_APP_ROUTE: true,
  },
}));

import { HtmlEmail } from "./EmailContents";
import {
  EmailAccountPreviewProvider,
  EmailAccountScopeProvider,
} from "@/providers/EmailAccountProvider";
import { SWRProvider } from "@/providers/SWRProvider";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import { forgetLoadedRemoteImagesForTest } from "@/utils/email/remote-images";

(globalThis as { React?: typeof React }).React = React;

const REMOTE_HTML =
  '<p>Hello</p><img src="https://cdn.example.com/photo.png" alt="Photo" />';

const settingByAccount: Record<string, string> = {
  "account-a": "ALWAYS",
  "account-b": "NEVER",
};

class MockResizeObserver {
  disconnect() {}
  observe() {}
  unobserve() {}
}

function account(id: string) {
  return {
    id,
    email: `${id}@example.com`,
    account: { provider: "google" },
    providerRateLimit: null,
  } as unknown as React.ComponentProps<
    typeof EmailAccountScopeProvider
  >["emailAccount"];
}

describe("HtmlEmail image setting in All accounts", () => {
  beforeEach(() => {
    forgetLoadedRemoteImagesForTest();
    window.localStorage.clear();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (String(input).startsWith("/api/mail/settings")) {
          const accountId = new Headers(init?.headers).get(
            EMAIL_ACCOUNT_HEADER,
          );
          return Response.json({
            layout: null,
            expandedPreview: false,
            bundleInbox: false,
            groupBySender: false,
            autoSummarize: true,
            instantReply: true,
            defaultSplitId: null,
            setup: "DONE",
            remoteImages: settingByAccount[accountId ?? ""] ?? "ALWAYS",
            splits: [],
          });
        }
        return Response.json({
          html: JSON.parse(String(init?.body)).html,
          remoteAssetsProxied: true,
        });
      }),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("uses the setting of the message's account, not the page's", async () => {
    // Account A is the page's account and loads images; account B, whose
    // message is open, is set to Never.
    render(
      <EmailAccountPreviewProvider>
        <EmailAccountScopeProvider emailAccount={account("account-a")}>
          <SWRProvider>
            <EmailAccountScopeProvider emailAccount={account("account-b")}>
              <HtmlEmail html={REMOTE_HTML} messageId="b-1" />
            </EmailAccountScopeProvider>
          </SWRProvider>
        </EmailAccountScopeProvider>
      </EmailAccountPreviewProvider>,
    );

    const fetchMock = vi.mocked(fetch);
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) =>
          String(url).startsWith("/api/mail/settings"),
        ),
      ).toBe(true),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    const settingsCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).startsWith("/api/mail/settings"),
    );
    expect(
      settingsCalls.map(([, init]) =>
        new Headers(init?.headers).get(EMAIL_ACCOUNT_HEADER),
      ),
    ).toEqual(["account-b"]);
    expect(
      fetchMock.mock.calls.filter(
        ([url]) => !String(url).startsWith("/api/mail/settings"),
      ),
    ).toEqual([]);
  });

  it("loads images for a message of an account set to Always", async () => {
    render(
      <EmailAccountPreviewProvider>
        <EmailAccountScopeProvider emailAccount={account("account-b")}>
          <SWRProvider>
            <EmailAccountScopeProvider emailAccount={account("account-a")}>
              <HtmlEmail html={REMOTE_HTML} messageId="a-1" />
            </EmailAccountScopeProvider>
          </SWRProvider>
        </EmailAccountScopeProvider>
      </EmailAccountPreviewProvider>,
    );

    await waitFor(() =>
      expect(
        vi
          .mocked(fetch)
          .mock.calls.some(
            ([url]) => !String(url).startsWith("/api/mail/settings"),
          ),
      ).toBe(true),
    );
  });
});

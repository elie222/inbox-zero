/** @vitest-environment jsdom */

import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteImagesSetting } from "@/utils/email/remote-images";

const imageSetting = vi.hoisted(() => ({
  value: "ASK" as RemoteImagesSetting | undefined,
  update: vi.fn(),
}));

vi.mock("@/hooks/useRemoteImagesSetting", () => ({
  useRemoteImagesSetting: () => imageSetting.value,
}));
vi.mock("@/hooks/useUpdateRemoteImagesSetting", () => ({
  useUpdateRemoteImagesSetting: () => imageSetting.update,
}));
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
import { forgetLoadedRemoteImagesForTest } from "@/utils/email/remote-images";

(globalThis as { React?: typeof React }).React = React;

const REMOTE_HTML =
  '<p>Hello</p><img src="https://cdn.example.com/photo.png" alt="Photo" />';

class MockResizeObserver {
  disconnect() {}
  observe() {}
  unobserve() {}
}

describe("HtmlEmail image settings", () => {
  beforeEach(() => {
    imageSetting.value = "ASK";
    imageSetting.update.mockReset();
    forgetLoadedRemoteImagesForTest();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string, init?: RequestInit) =>
        Response.json({
          html: JSON.parse(String(init?.body)).html.replace(
            "https://cdn.example.com/photo.png",
            "https://app.example.com/api/image-proxy?u=photo",
          ),
          remoteAssetsProxied: true,
        }),
      ),
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("asks before loading remote images, then loads them through the proxy", async () => {
    render(<HtmlEmail html={REMOTE_HTML} messageId="ask-1" />);

    expect(await screen.findByTestId("load-images-bar")).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
    expect(frameDocument()).toContain("img-src data:;");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Load images" }));
    });

    await waitFor(() =>
      expect(allFrameDocuments()).toContain("/api/image-proxy?u=photo"),
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("load-images-bar")).toBeNull();
  });

  it("switches the account to always load from the bar", async () => {
    render(<HtmlEmail html={REMOTE_HTML} messageId="ask-2" />);

    const alwaysLoad = await screen.findByRole("button", {
      name: "Always load",
    });
    await act(async () => {
      fireEvent.click(alwaysLoad);
    });

    expect(imageSetting.update).toHaveBeenCalledWith("ALWAYS");
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  });

  it("shows no bar for a message without remote images", () => {
    render(<HtmlEmail html="<p>Plain text only</p>" messageId="ask-3" />);

    expect(screen.queryByTestId("load-images-bar")).toBeNull();
  });

  it("never loads remote images and offers no bar when set to Never", async () => {
    imageSetting.value = "NEVER";
    render(<HtmlEmail html={REMOTE_HTML} messageId="never-1" />);

    await act(async () => {});
    expect(screen.queryByTestId("load-images-bar")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(frameDocument()).toContain("img-src data:;");
    expect(frameDocument()).toContain("visibility: hidden");
  });

  it("holds remote images back until the setting has loaded", async () => {
    imageSetting.value = undefined;
    const { rerender } = render(
      <HtmlEmail html={REMOTE_HTML} messageId="loading-1" />,
    );

    await act(async () => {});
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByTestId("load-images-bar")).toBeNull();

    imageSetting.value = "ALWAYS";
    rerender(<HtmlEmail html={REMOTE_HTML} messageId="loading-1" />);
    await waitFor(() =>
      expect(allFrameDocuments()).toContain("/api/image-proxy?u=photo"),
    );
  });

  it("loads remote images straight away when set to Always", async () => {
    imageSetting.value = "ALWAYS";
    render(<HtmlEmail html={REMOTE_HTML} messageId="always-1" />);

    expect(screen.queryByTestId("load-images-bar")).toBeNull();
    await waitFor(() =>
      expect(allFrameDocuments()).toContain("/api/image-proxy?u=photo"),
    );
  });
});

// A new document is prepared in a hidden frame before it replaces the shown one.
function allFrameDocuments() {
  return Array.from(document.querySelectorAll("iframe"))
    .map((frame) => frame.getAttribute("srcdoc") ?? "")
    .join("\n");
}

function frameDocument() {
  return (
    screen.getByTitle("Email content preview").getAttribute("srcdoc") ?? ""
  );
}

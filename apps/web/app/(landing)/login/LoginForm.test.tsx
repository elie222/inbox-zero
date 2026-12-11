/** @vitest-environment jsdom */

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockUseSearchParams = vi.fn();
const mockSignInWithSocialRedirect = vi.fn();
const mockSignInSocial = vi.fn();
const mockToastError = vi.fn();
const mockPosthogCapture = vi.fn();

(globalThis as { React?: typeof React }).React = React;

vi.mock("next/navigation", () => ({
  useSearchParams: () => mockUseSearchParams(),
}));

vi.mock("next/image", () => ({
  default: ({
    unoptimized: _unoptimized,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { unoptimized?: boolean }) => (
    // biome-ignore lint/performance/noImgElement: test-only mock
    <img
      {...props}
      alt={props.alt || ""}
      width={Number(props.width) || 1}
      height={Number(props.height) || 1}
    />
  ),
}));

vi.mock("@/utils/auth-client", () => ({
  signInWithSocialRedirect: (
    ...args: Parameters<typeof mockSignInWithSocialRedirect>
  ) => mockSignInWithSocialRedirect(...args),
  signIn: {
    social: (...args: Parameters<typeof mockSignInSocial>) =>
      mockSignInSocial(...args),
  },
}));

vi.mock("@/components/Toast", () => ({
  toastError: (...args: Parameters<typeof mockToastError>) =>
    mockToastError(...args),
}));

vi.mock("posthog-js/react", () => ({
  usePostHog: () => ({ capture: mockPosthogCapture }),
}));

vi.mock("@/utils/redirect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/redirect")>();
  return {
    ...actual,
    redirectToSafeUrl: vi.fn(),
  };
});

import { LoginForm } from "@/app/(landing)/login/LoginForm";

describe("LoginForm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseSearchParams.mockReturnValue({
      get: () => null,
    });
  });

  afterEach(() => {
    cleanup();
    window.inboxZeroDesktop = undefined;
  });

  it("keeps secondary options off the main login page", () => {
    render(
      <LoginForm
        enabledProviders={["google", "microsoft", "apple", "sso"]}
        useGoogleOauthEmulator
      />,
    );

    expect(
      screen.getAllByRole("button").map((button) => button.textContent),
    ).toEqual(["Sign in with Google", "Sign in with Microsoft"]);
  });

  it("starts Apple sign-in directly when no primary provider is configured", async () => {
    mockSignInSocial.mockResolvedValue(undefined);

    render(<LoginForm enabledProviders={["apple"]} useGoogleOauthEmulator />);

    fireEvent.click(
      screen.getByRole("button", { name: /continue with apple/i }),
    );

    await waitFor(() => {
      expect(mockSignInSocial).toHaveBeenCalledWith({
        provider: "apple",
        callbackURL: "/connect-mailbox?next=%2Fwelcome-redirect",
        errorCallbackURL: "/login/error",
      });
    });
  });

  it("preserves next path for Apple sign-in", async () => {
    mockUseSearchParams.mockReturnValue({
      get: (key: string) =>
        key === "next" ? "/organizations/invitations/invite_123/accept" : null,
    });
    mockSignInSocial.mockResolvedValue(undefined);

    render(
      <LoginForm
        enabledProviders={["apple"]}
        useGoogleOauthEmulator
        otherOptions
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /continue with apple/i }),
    );

    await waitFor(() => {
      expect(mockSignInSocial).toHaveBeenCalledWith({
        provider: "apple",
        callbackURL:
          "/connect-mailbox?next=%2Forganizations%2Finvitations%2Finvite_123%2Faccept",
        errorCallbackURL: "/login/error?reason=org_invite",
      });
    });
  });

  it("shows a stable message for Safari network failures during Microsoft sign-in", async () => {
    mockSignInSocial.mockRejectedValue(new Error("Load failed"));

    render(
      <LoginForm enabledProviders={["microsoft"]} useGoogleOauthEmulator />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /sign in with microsoft/i }),
    );

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith({
        title: "Error signing in with Microsoft",
        description:
          "Could not start sign-in. Please check that this app is opened from its configured public URL, then try again.",
      });
    });
  });

  it("starts desktop system-browser auth instead of in-window OAuth", async () => {
    const startAuth = vi.fn().mockResolvedValue(undefined);
    window.inboxZeroDesktop = { startAuth };

    render(
      <LoginForm
        enabledProviders={["google"]}
        useGoogleOauthEmulator={false}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /sign in with google/i }),
    );

    await waitFor(() => {
      expect(startAuth).toHaveBeenCalledWith("google", {
        callbackPath: "/welcome-redirect",
      });
    });
    expect(mockSignInSocial).not.toHaveBeenCalled();
    expect(mockSignInWithSocialRedirect).not.toHaveBeenCalled();
  });

  it("starts desktop auth even when the Google OAuth emulator is enabled", async () => {
    const startAuth = vi.fn().mockResolvedValue(undefined);
    window.inboxZeroDesktop = { startAuth };

    render(<LoginForm enabledProviders={["google"]} useGoogleOauthEmulator />);

    fireEvent.click(
      screen.getByRole("button", { name: /sign in with google/i }),
    );

    await waitFor(() => {
      expect(startAuth).toHaveBeenCalledWith("google", {
        callbackPath: "/welcome-redirect",
      });
    });
    expect(mockSignInWithSocialRedirect).not.toHaveBeenCalled();
  });

  it("passes Apple's connect-mailbox callback through desktop auth", async () => {
    const startAuth = vi.fn().mockResolvedValue(undefined);
    window.inboxZeroDesktop = { startAuth };

    render(
      <LoginForm
        enabledProviders={["apple"]}
        useGoogleOauthEmulator
        otherOptions
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /continue with apple/i }),
    );

    await waitFor(() => {
      expect(startAuth).toHaveBeenCalledWith("apple", {
        callbackPath: "/connect-mailbox?next=%2Fwelcome-redirect",
      });
    });
    expect(mockSignInSocial).not.toHaveBeenCalled();
  });

  it("renders the reviewer sign-in link with the OAuth next path when enabled", () => {
    const oauthNext =
      "/api/auth/oauth2/authorize?client_id=test&scope=mcp%3Aread";
    mockUseSearchParams.mockReturnValue({
      get: (key: string) => (key === "next" ? oauthNext : null),
    });

    render(
      <LoginForm
        enabledProviders={["google", "microsoft"]}
        useGoogleOauthEmulator={false}
        showReviewSignIn
      />,
    );

    const link = screen.getByRole("link", {
      name: /reviewer sign in \(email & password\)/i,
    });
    expect(link.getAttribute("href")).toBe(
      `/app-review/sign-in?next=${encodeURIComponent(oauthNext)}`,
    );
  });
});

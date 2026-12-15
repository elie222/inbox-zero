/** @vitest-environment jsdom */

import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PremiumTier } from "@/generated/prisma/enums";
import Pricing from "./Pricing";

const mockUsePremium = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("posthog-js/react", () => ({
  usePostHog: () => ({ capture: vi.fn() }),
}));

vi.mock("@/hooks/usePremium", () => ({
  usePremium: () => mockUsePremium(),
}));

vi.mock("@/app/(app)/premium/ManageSubscription", () => ({
  ManageSubscription: () => null,
}));

vi.mock("@/utils/actions/premium", () => ({
  generateCheckoutSessionAction: vi.fn(),
  getBillingPortalUrlAction: vi.fn(),
}));

vi.mock("@/utils/actions/email-account-cookie", () => ({
  clearLastEmailAccountAction: vi.fn(),
  setLastEmailAccountAction: vi.fn(),
}));

function renderPricing() {
  const i18n = setupI18n({ locale: "en", messages: { en: {} } });
  return render(
    <I18nProvider i18n={i18n}>
      <Pricing />
    </I18nProvider>,
  );
}

describe("Pricing", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows 7-day trial copy for a first-time user without a prior Stripe subscription", () => {
    mockUsePremium.mockReturnValue({
      premium: null,
      isPremium: false,
      isLoading: false,
      error: undefined,
      data: { id: "user-1" },
      canManageBilling: true,
    });

    renderPricing();

    expect(
      screen.getByText("Try for free, affordable paid plans"),
    ).toBeTruthy();
    expect(
      screen.getAllByRole("button", { name: "Try free for 7 days" }),
    ).toHaveLength(3);
  });

  it("shows non-trial Subscribe copy for a returning user with a canceled Stripe subscription", () => {
    mockUsePremium.mockReturnValue({
      premium: {
        stripeSubscriptionId: "sub_canceled_123",
        stripeSubscriptionStatus: "canceled",
        stripeCancelAtPeriodEnd: false,
        stripeEndedAt: new Date("2026-01-01T00:00:00.000Z"),
        tier: null,
      },
      isPremium: false,
      isLoading: false,
      error: undefined,
      data: { id: "user-1" },
      canManageBilling: true,
    });

    renderPricing();

    expect(screen.getByText("Choose your plan")).toBeTruthy();
    expect(
      screen.queryByText("Try for free, affordable paid plans"),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Try free for 7 days" }),
    ).toBeNull();
    expect(screen.getAllByRole("button", { name: "Subscribe" })).toHaveLength(
      3,
    );
  });

  it("shows Current plan and Switch to this plan for an active Stripe subscriber", () => {
    mockUsePremium.mockReturnValue({
      premium: {
        stripeSubscriptionId: "sub_active_123",
        stripeSubscriptionStatus: "active",
        stripeRenewsAt: new Date("2027-01-01T00:00:00.000Z"),
        tier: PremiumTier.PLUS_ANNUALLY,
      },
      isPremium: true,
      isLoading: false,
      error: undefined,
      data: { id: "user-1" },
      canManageBilling: true,
    });

    renderPricing();

    expect(screen.getByText("Choose your plan")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Current plan" })).toBeTruthy();
    expect(
      screen.getAllByRole("button", { name: "Switch to this plan" }),
    ).toHaveLength(2);
    expect(
      screen.queryByRole("button", { name: "Try free for 7 days" }),
    ).toBeNull();
  });
});

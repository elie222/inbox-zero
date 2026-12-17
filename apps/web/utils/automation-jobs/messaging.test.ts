import { describe, expect, it, vi } from "vitest";
import {
  MessagingProvider,
  MessagingRoutePurpose,
} from "@/generated/prisma/enums";
import { createTestLogger } from "@/__tests__/helpers";
import { sendAutomationMessage } from "@/utils/automation-jobs/messaging";
import { isAutomationMessagingChannelReady } from "@/utils/automation-jobs/messaging-channel";

const openDM = vi.hoisted(() => vi.fn());
vi.mock("@/utils/messaging/chat-sdk/adapters", () => ({
  getMessagingAdapterRegistry: () => ({ typedAdapters: { teams: { openDM } } }),
}));

describe("automation job messaging channel helpers", () => {
  it("rejects an obsolete Teams recipient before opening a DM", async () => {
    await expect(
      sendAutomationMessage({
        channel: {
          provider: "TEAMS",
          accessToken: null,
          providerUserId: "replacement",
        },
        route: { targetType: "DIRECT_MESSAGE", targetId: "previous" },
        text: "Test notification",
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("Teams destination does not match the connected user");
    expect(openDM).not.toHaveBeenCalled();
  });

  it("requires a scheduled check-in route before a channel is ready", () => {
    expect(
      isAutomationMessagingChannelReady(
        createAutomationChannel({
          provider: MessagingProvider.SLACK,
          accessToken: "xoxb-token",
          routes: [],
        }),
      ),
    ).toBe(false);
  });

  it("does not treat a rule-only route as ready for execution", () => {
    expect(
      isAutomationMessagingChannelReady(
        createAutomationChannel({
          provider: MessagingProvider.SLACK,
          accessToken: "xoxb-token",
          providerUserId: "U123",
          routes: [
            {
              purpose: MessagingRoutePurpose.RULE_NOTIFICATIONS,
              targetId: "destination-1",
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  it("requires an access token for Slack readiness", () => {
    expect(
      isAutomationMessagingChannelReady(
        createAutomationChannel({
          provider: MessagingProvider.SLACK,
          accessToken: "xoxb-token",
          providerUserId: "U123",
        }),
      ),
    ).toBe(true);

    expect(
      isAutomationMessagingChannelReady(
        createAutomationChannel({
          provider: MessagingProvider.SLACK,
          accessToken: null,
          providerUserId: "U123",
        }),
      ),
    ).toBe(false);

    expect(
      isAutomationMessagingChannelReady(
        createAutomationChannel({
          provider: MessagingProvider.SLACK,
          accessToken: "xoxb-token",
          providerUserId: null,
        }),
      ),
    ).toBe(false);
  });

  it("requires a provider user id for Teams readiness", () => {
    expect(
      isAutomationMessagingChannelReady(
        createAutomationChannel({
          provider: MessagingProvider.TEAMS,
          accessToken: null,
          providerUserId: "29:teams-user",
        }),
      ),
    ).toBe(true);

    expect(
      isAutomationMessagingChannelReady(
        createAutomationChannel({
          provider: MessagingProvider.TEAMS,
          accessToken: null,
          providerUserId: null,
        }),
      ),
    ).toBe(false);
  });

  it("treats Telegram as ready when connected with a route", () => {
    expect(
      isAutomationMessagingChannelReady(
        createAutomationChannel({
          provider: MessagingProvider.TELEGRAM,
          accessToken: null,
        }),
      ),
    ).toBe(true);
  });
});

function createAutomationChannel({
  provider,
  accessToken,
  providerUserId = null,
  routes = [
    {
      purpose: MessagingRoutePurpose.SCHEDULED_CHECK_INS,
      targetId: "destination-1",
    },
  ],
}: {
  provider: MessagingProvider;
  accessToken: string | null;
  providerUserId?: string | null;
  routes?: Array<{
    purpose: MessagingRoutePurpose;
    targetId: string;
  }>;
}) {
  return {
    provider,
    isConnected: true,
    accessToken,
    providerUserId,
    routes,
  };
}

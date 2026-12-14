import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sendActionRequiredEmail } from "@inboxzero/transactional-email";
import { createTestLogger } from "@/__tests__/helpers";
import {
  addUserErrorMessageWithNotification,
  clearAccountDisconnectedErrorIfResolved,
  clearSpecificErrorMessages,
  ErrorType,
} from "@/utils/error-messages";
import prisma from "@/utils/prisma";

vi.mock("@inboxzero/transactional-email", () => ({
  sendActionRequiredEmail: vi.fn(),
}));
vi.mock("@/utils/unsubscribe", () => ({
  createUnsubscribeToken: vi.fn(async () => "test"),
}));

const userId = "error-notifications-db-user";
const logger = createTestLogger();
const input = {
  userId,
  userEmail: "error-notifications@example.org",
  emailAccountId: "test-account",
  errorType: ErrorType.EMAIL_WATCH_LAPSED,
  errorMessage: "Watch stopped",
  logger,
};

describe.skipIf(!process.env.RUN_DB_TESTS)(
  "error notification delivery",
  () => {
    beforeEach(async () => {
      vi.clearAllMocks();
      await cleanup();
      await prisma.user.create({
        data: { id: userId, email: input.userEmail },
      });
    });
    afterAll(cleanup);

    it("claims one send per key and preserves concurrent errors", async () => {
      await Promise.all(
        ["one", "two", "one", "two"].map((storageKey) =>
          addUserErrorMessageWithNotification({ ...input, storageKey }),
        ),
      );
      expect(sendActionRequiredEmail).toHaveBeenCalledTimes(2);
      expect(await messages()).toEqual({
        one: expect.objectContaining({ emailSentAt: expect.any(String) }),
        two: expect.objectContaining({ emailSentAt: expect.any(String) }),
      });
    });
    it("rejects stale disconnects after reconnect or a newer incident", async () => {
      const disconnectedAt = new Date("2026-04-03T10:00:00.000Z");
      const account = await prisma.account.create({
        data: {
          userId,
          provider: "google",
          providerAccountId: input.emailAccountId,
          disconnectedAt,
        },
      });
      await prisma.emailAccount.create({
        data: {
          id: input.emailAccountId,
          userId,
          accountId: account.id,
          email: input.userEmail,
        },
      });
      const notice = {
        ...input,
        errorType: ErrorType.ACCOUNT_DISCONNECTED,
        disconnectedAt,
      };
      await addUserErrorMessageWithNotification(notice);
      const key = "Account disconnected:test-account";
      expect(sendActionRequiredEmail).toHaveBeenCalledTimes(1);
      expect(await messages()).toMatchObject({
        [key]: {
          disconnectedAt: disconnectedAt.toISOString(),
          emailSentAt: expect.any(String),
        },
      });

      await prisma.account.update({
        where: { id: account.id },
        data: { disconnectedAt: null },
      });
      await clearAccountDisconnectedErrorIfResolved({ userId, logger });
      await addUserErrorMessageWithNotification(notice);
      expect(await messages()).toEqual({});
      expect(sendActionRequiredEmail).toHaveBeenCalledTimes(1);

      const nextDisconnect = new Date(disconnectedAt.getTime() + 1000);
      await prisma.account.update({
        where: { id: account.id },
        data: { disconnectedAt: nextDisconnect },
      });
      await addUserErrorMessageWithNotification(notice);
      expect(await messages()).toEqual({});
      expect(sendActionRequiredEmail).toHaveBeenCalledTimes(1);

      await addUserErrorMessageWithNotification({
        ...notice,
        disconnectedAt: nextDisconnect,
      });
      const latest = await messages();
      expect(latest).toMatchObject({
        [key]: {
          disconnectedAt: nextDisconnect.toISOString(),
          emailSentAt: expect.any(String),
        },
      });
      await addUserErrorMessageWithNotification({
        ...notice,
        errorMessage: "Stale warning",
      });
      expect(await messages()).toEqual(latest);
      expect(sendActionRequiredEmail).toHaveBeenCalledTimes(2);
    });
    it("notifies each disconnected mailbox once", async () => {
      for (const emailAccountId of ["one", "two", "one"]) {
        await addUserErrorMessageWithNotification({
          ...input,
          emailAccountId,
          errorType: ErrorType.ACCOUNT_DISCONNECTED,
        });
      }
      expect(sendActionRequiredEmail).toHaveBeenCalledTimes(2);
      expect(await messages()).toMatchObject({
        "Account disconnected:one": { emailSentAt: expect.any(String) },
        "Account disconnected:two": { emailSentAt: expect.any(String) },
      });
    });
    it("recovers a claim left behind by an interrupted worker", async () => {
      await prisma.user.update({
        where: { id: userId },
        data: {
          errorMessages: {
            [input.errorType]: {
              message: input.errorMessage,
              timestamp: new Date().toISOString(),
              emailClaim: { id: "stale", expiresAt: Date.now() - 1 },
            },
          },
        },
      });
      await addUserErrorMessageWithNotification(input);
      expect(sendActionRequiredEmail).toHaveBeenCalledTimes(1);
      expect(await messages()).toMatchObject({
        [input.errorType]: { emailSentAt: expect.any(String) },
      });
    });
    it("allows a retry after a failed send", async () => {
      vi.mocked(sendActionRequiredEmail).mockRejectedValueOnce(
        new Error("delivery failed"),
      );
      await addUserErrorMessageWithNotification(input);
      await addUserErrorMessageWithNotification(input);
      expect(sendActionRequiredEmail).toHaveBeenCalledTimes(2);
      expect(await messages()).toMatchObject({
        [input.errorType]: { emailSentAt: expect.any(String) },
      });
    });
    it("does not mark a replacement as sent when the original delivery finishes", async () => {
      const replacement = { ...input, errorMessage: "Updated warning" };
      vi.mocked(sendActionRequiredEmail).mockImplementationOnce(async () => {
        await addUserErrorMessageWithNotification(replacement);
      });
      await addUserErrorMessageWithNotification(input);
      expect(await messages()).toEqual({
        [input.errorType]: {
          message: replacement.errorMessage,
          timestamp: expect.any(String),
          actionLabel: expect.any(String),
          actionUrl: expect.any(String),
        },
      });
      await addUserErrorMessageWithNotification(replacement);
      expect(sendActionRequiredEmail).toHaveBeenCalledTimes(2);
    });
    it("does not resurrect a cleared error when delivery completes", async () => {
      vi.mocked(sendActionRequiredEmail).mockImplementationOnce(async () => {
        await clearSpecificErrorMessages({
          userId,
          errorTypes: [input.errorType],
          logger,
        });
        return;
      });
      await addUserErrorMessageWithNotification(input);
      expect(await messages()).toEqual({});
    });
  },
);
async function messages() {
  return (
    await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { errorMessages: true },
    })
  ).errorMessages;
}
async function cleanup() {
  await prisma.user.deleteMany({ where: { id: userId } });
}

import { unfinishedImmediateActionFilter } from "@/utils/ai/choose-rule/rule-claim";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { recoverAbandonedRule } from "@/utils/ai/executed-action-outcome";
import { createTestLogger } from "@/__tests__/helpers";
import { claimDigestRetry, acknowledgeDigestRetry } from "@/utils/digest/retry";
import { checkAndCompleteExecutedRule } from "@/utils/scheduled-actions/executor";
import { DigestStatus } from "@/generated/prisma/enums";

const RUN_DB_TESTS = process.env.RUN_DB_TESTS;

describe.skipIf(!RUN_DB_TESTS)(
  "digest claims (real database)",
  { timeout: 30_000 },
  () => {
    let prisma: typeof import("@/utils/prisma").default;
    let claimPendingDigests: typeof import("@/utils/digest/claim-pending-digests").claimPendingDigests;
    let renewDigestClaim: typeof import("@/utils/digest/claim-pending-digests").renewDigestClaim;
    let emailAccountId: string;

    const accountEmail = "digest-claim-test@example.com";
    const pendingDigestIds = ["digest-pending-1"];
    const staleProcessingDigestId = "digest-processing-stale";
    const freshProcessingDigestId = "digest-processing-fresh";
    const sentDigestId = "digest-sent";
    const now = new Date("2026-07-30T18:00:00.000Z");

    beforeAll(async () => {
      prisma = (await import("@/utils/prisma")).default;
      ({ claimPendingDigests, renewDigestClaim } = await import(
        "@/utils/digest/claim-pending-digests"
      ));
    });

    beforeEach(async () => {
      await prisma.user.deleteMany({ where: { email: accountEmail } });

      const user = await prisma.user.create({ data: { email: accountEmail } });
      const account = await prisma.account.create({
        data: {
          userId: user.id,
          provider: "google",
          providerAccountId: accountEmail,
          type: "oauth",
        },
      });
      const emailAccount = await prisma.emailAccount.create({
        data: {
          email: accountEmail,
          userId: user.id,
          accountId: account.id,
        },
      });
      emailAccountId = emailAccount.id;

      await prisma.digest.createMany({
        data: [
          ...pendingDigestIds.map((id) => ({
            id,
            emailAccountId,
            status: DigestStatus.PENDING,
          })),
          {
            id: staleProcessingDigestId,
            emailAccountId,
            status: DigestStatus.PROCESSING,
            updatedAt: new Date("2026-07-30T17:49:59.000Z"),
          },
          {
            id: freshProcessingDigestId,
            emailAccountId,
            status: DigestStatus.PROCESSING,
            updatedAt: new Date("2026-07-30T17:59:00.000Z"),
          },
          {
            id: sentDigestId,
            emailAccountId,
            status: DigestStatus.SENT,
          },
        ],
      });
    });

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { email: accountEmail } });
    });

    test("manual recovery leaves an old rule with scheduled work to its worker", async () => {
      const old = new Date(Date.now() - 24 * 60 * 60_000);
      const message = {
        emailAccountId,
        threadId: "thread",
        messageId: "message",
      };
      const rule = await prisma.executedRule.create({
        data: {
          ...message,
          automated: true,
          status: "APPLYING",
          createdAt: old,
          updatedAt: old,
          scheduledActions: {
            create: {
              ...message,
              actionType: "ARCHIVE",
              scheduledFor: new Date(),
            },
          },
        },
        include: { scheduledActions: true },
      });
      const where = { id: rule.scheduledActions[0].id };
      await prisma.scheduledAction.update({
        where,
        data: { status: "EXECUTING" },
      });
      const action = await prisma.executedAction.create({
        data: {
          type: "ARCHIVE",
          executedRuleId: rule.id,
          scheduledAction: { connect: where },
        },
      });
      expect((await recoverAbandonedRule(rule.id)).count).toBe(0);
      await prisma.executedAction.update({
        where: { id: action.id },
        data: { executionStatus: "SUCCEEDED" },
      });
      await prisma.scheduledAction.update({
        where,
        data: { status: "COMPLETED" },
      });
      await checkAndCompleteExecutedRule(rule.id, createTestLogger());
      expect(
        await prisma.executedRule.findUniqueOrThrow({ where: { id: rule.id } }),
      ).toMatchObject({ status: "APPLIED" });
    });

    test.each([
      "PENDING",
      "EXECUTING",
    ] as const)("recovers an immediate failure alongside %s scheduled work", async (status) => {
      const old = new Date(Date.now() - 24 * 60 * 60_000);
      const message = {
        emailAccountId,
        threadId: "thread",
        messageId: "message",
      };
      const rule = await prisma.executedRule.create({
        data: {
          ...message,
          automated: true,
          status: "APPLYING",
          createdAt: old,
          updatedAt: old,
          actionItems: {
            create: { type: "MARK_READ", executionStatus: "FAILED" },
          },
          scheduledActions: {
            create: {
              ...message,
              status,
              actionType: "ARCHIVE",
              scheduledFor:
                status === "PENDING" ? new Date(Date.now() + 86_400_000) : old,
            },
          },
        },
        include: { scheduledActions: true },
      });
      const where = { id: rule.scheduledActions[0].id };
      if (status === "EXECUTING")
        await prisma.executedAction.create({
          data: {
            type: "ARCHIVE",
            executedRuleId: rule.id,
            scheduledAction: { connect: where },
          },
        });
      expect((await recoverAbandonedRule(rule.id)).count).toBe(1);
      expect(
        await prisma.scheduledAction.findUniqueOrThrow({ where }),
      ).toMatchObject({ status });
      const retry = await prisma.executedRule.update({
        where: { id: rule.id },
        data: { status: "APPLYING" },
        include: { actionItems: { where: unfinishedImmediateActionFilter } },
      });
      expect(retry.actionItems.map((item) => item.type)).toEqual(["MARK_READ"]);
      await prisma.scheduledAction.update({
        where,
        data: { status: "FAILED" },
      });
      await checkAndCompleteExecutedRule(rule.id, createTestLogger());
      expect(
        await prisma.executedRule.findUniqueOrThrow({ where: { id: rule.id } }),
      ).toMatchObject({ status: "APPLYING" });
    });

    test.each([
      null,
      "FAILED",
    ] as const)("delayed completion protects a live retry and recovers an abandoned one (%s)", async (executionStatus) => {
      const rule = await prisma.executedRule.create({
        data: {
          emailAccountId,
          threadId: "thread",
          messageId: "message",
          automated: true,
          status: "APPLYING",
          actionItems: { create: { type: "DRAFT_EMAIL", executionStatus } },
        },
      });
      await checkAndCompleteExecutedRule(rule.id, createTestLogger());
      expect(
        await prisma.executedRule.findUniqueOrThrow({ where: { id: rule.id } }),
      ).toMatchObject({ status: "APPLYING" });
      const secondClaim = await prisma.executedRule.updateMany({
        where: { id: rule.id, status: "ERROR" },
        data: { status: "APPLYING" },
      });
      expect(secondClaim.count).toBe(0);
      await prisma.executedRule.update({
        where: { id: rule.id },
        data: { updatedAt: new Date(Date.now() - 31 * 60_000) },
      });
      await checkAndCompleteExecutedRule(rule.id, createTestLogger());
      expect(
        await prisma.executedRule.findUniqueOrThrow({ where: { id: rule.id } }),
      ).toMatchObject({ status: "ERROR" });
    });

    test("a delayed success preserves the failed digest until a single retry reaches the worker", async () => {
      const logger = createTestLogger();
      const rule = await prisma.executedRule.create({
        data: {
          emailAccountId,
          threadId: "thread",
          messageId: "message",
          automated: true,
          status: "ERROR",
          actionItems: {
            create: {
              type: "DIGEST",
              executionStatus: "FAILED",
              executionError: { code: "DIGEST_SCHEDULE_LOOKUP_FAILED" },
            },
          },
        },
        include: { actionItems: true },
      });
      await checkAndCompleteExecutedRule(rule.id, logger);
      expect(
        (
          await prisma.executedRule.findUniqueOrThrow({
            where: { id: rule.id },
          })
        ).status,
      ).toBe("ERROR");
      await prisma.executedRule.update({
        where: { id: rule.id },
        data: { status: "APPLYING" },
      });
      await checkAndCompleteExecutedRule(rule.id, logger);
      expect(
        await prisma.executedRule.findUniqueOrThrow({ where: { id: rule.id } }),
      ).toMatchObject({ status: "APPLYING" });
      const id = rule.actionItems[0].id;
      const claim = () => claimDigestRetry(id, logger);
      expect((await Promise.all([claim(), claim()])).sort()).toEqual([
        "claimed",
        "unavailable",
      ]);
      // Simulate losing the producer's success write after dispatch.
      const read = () =>
        prisma.executedAction.findUniqueOrThrow({ where: { id } });
      const pending = await read();
      expect(pending.executionStatus).toBe("FAILED");
      if (!pending.executionStartedAt)
        throw new Error("Missing dispatch claim");
      expect(await claim()).toBe("unavailable");
      // A sibling action failed and was retried before the receipt arrived.
      await prisma.executedRule.update({
        where: { id: rule.id },
        data: { status: "ERROR" },
      });
      await acknowledgeDigestRetry(id, pending.executionStartedAt);
      expect(await read()).toMatchObject({
        executionStatus: "SUCCEEDED",
        executionError: null,
      });
      expect(await claim()).toBe("completed");
      expect(
        await prisma.executedRule.findUniqueOrThrow({ where: { id: rule.id } }),
      ).toMatchObject({ status: "APPLIED" });
    });

    test("claims pending and stale digests only once across concurrent workers", async () => {
      const [firstClaim, secondClaim] = await Promise.all([
        claimPendingDigests({ emailAccountId, now }),
        claimPendingDigests({ emailAccountId, now }),
      ]);

      const claimedIds = [...firstClaim.digestIds, ...secondClaim.digestIds];

      expect(claimedIds).toHaveLength(2);
      expect(new Set(claimedIds)).toEqual(
        new Set([...pendingDigestIds, staleProcessingDigestId]),
      );
      expect(claimedIds).not.toContain(freshProcessingDigestId);
      expect(claimedIds).not.toContain(sentDigestId);

      const digests = await prisma.digest.findMany({
        where: { emailAccountId },
        select: { id: true, status: true },
      });
      expect(
        digests.filter((digest) => digest.status === DigestStatus.PROCESSING),
      ).toHaveLength(3);
      expect(
        digests.filter((digest) => digest.status === DigestStatus.SENT),
      ).toHaveLength(1);
    });

    test("prevents an old worker from renewing a reclaimed digest", async () => {
      const firstClaim = await claimPendingDigests({ emailAccountId, now });
      const reclaimedAt = new Date("2026-07-30T18:11:00.000Z");

      const secondClaim = await claimPendingDigests({
        emailAccountId,
        now: reclaimedAt,
      });

      expect(secondClaim.digestIds).toEqual(
        expect.arrayContaining(firstClaim.digestIds),
      );
      expect(
        await renewDigestClaim(
          firstClaim,
          new Date("2026-07-30T18:12:00.000Z"),
        ),
      ).toBeNull();
    });

    test("does not renew any digests when part of the claim is no longer owned", async () => {
      const claim = await claimPendingDigests({ emailAccountId, now });
      const competingClaimAt = new Date("2026-07-30T18:01:00.000Z");
      const renewalAt = new Date("2026-07-30T18:02:00.000Z");

      expect(claim.digestIds.length).toBeGreaterThan(0);

      await prisma.digest.update({
        where: { id: claim.digestIds[0] },
        data: { updatedAt: competingClaimAt },
      });

      expect(await renewDigestClaim(claim, renewalAt)).toBeNull();

      const digests = await prisma.digest.findMany({
        where: { id: { in: claim.digestIds } },
        select: { id: true, updatedAt: true },
      });

      expect(digests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ updatedAt: competingClaimAt }),
        ]),
      );
      expect(digests).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ updatedAt: renewalAt }),
        ]),
      );
    });
  },
);

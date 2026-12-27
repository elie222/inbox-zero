import { afterAll, beforeAll, describe, expect, it } from "vitest";
import prisma from "@/utils/prisma";
import {
  setMemberOrganizationRuleEnabled,
  setOrganizationRuleEnabled,
} from "@/utils/organizations/rules";

const id = "org-rule-enablement-test";
const where = { id };

describe.skipIf(!process.env.RUN_DB_TESTS)("managed rule enablement", () => {
  beforeAll(async () => {
    await cleanup();
    const email = "rule-enablement@example.org";
    await prisma.user.create({ data: { id, email } });
    const account = await prisma.account.create({
      data: { userId: id, provider: "google", providerAccountId: id },
    });
    await prisma.emailAccount.create({
      data: { id, email, userId: id, accountId: account.id },
    });
    await prisma.organization.create({ data: { id, name: id, slug: id } });
    await prisma.organizationRule.create({
      data: { id, name: id, organizationId: id, enabled: false },
    });
  });
  afterAll(cleanup);

  it("ignores stale copy writes and preserves the member choice across admin toggles", async () => {
    const copy = await prisma.rule.create({
      data: {
        id,
        name: id,
        emailAccountId: id,
        organizationRuleId: id,
        organizationRuleMemberEnabled: true,
        enabled: true,
      },
    });
    expect(copy.enabled).toBe(false);
    const admin = (enabled: boolean) =>
      setOrganizationRuleEnabled({
        organizationId: id,
        organizationRuleId: id,
        enabled,
      });
    const member = (enabled: boolean) =>
      setMemberOrganizationRuleEnabled({
        emailAccountId: id,
        ruleId: id,
        enabled,
      });
    const read = () => prisma.rule.findUniqueOrThrow({ where });
    await admin(true);
    expect((await read()).enabled).toBe(true);
    // The old pause writes copies in a separate statement, possibly after resume.
    await admin(false);
    await admin(true);
    await prisma.rule.updateMany({
      where: { organizationRuleId: id },
      data: { enabled: false },
    });
    expect(await read()).toMatchObject({
      enabled: true,
      organizationRuleAdminStopped: false,
    });
    await admin(true);
    expect((await read()).enabled).toBe(true);
    // The previous platform shutdown also clears follow-ups in the same transaction.
    const disableFollowUps = () =>
      prisma.emailAccount.updateMany({
        where: { id: { in: [id] } },
        data: { followUpAwaitingReplyDays: null, followUpNeedsReplyDays: null },
      });
    await admin(false);
    await disableFollowUps();
    expect((await read()).organizationRuleAdminStopped).toBe(false);
    await admin(true);
    await prisma.rule.create({
      data: { name: "Personal rule", emailAccountId: id },
    });
    await prisma.$transaction([
      prisma.rule.updateMany({
        where: { emailAccountId: id, organizationRuleId: null },
        data: { enabled: false },
      }),
      disableFollowUps(),
    ]);
    expect((await read()).enabled).toBe(true);
    await prisma.$transaction([
      prisma.rule.updateMany({
        where: { emailAccountId: { in: [id] } },
        data: { enabled: false },
      }),
      disableFollowUps(),
    ]);
    await admin(true);
    await admin(false);
    await admin(true);
    expect(await read()).toMatchObject({
      enabled: false,
      organizationRuleMemberEnabled: true,
      organizationRuleAdminStopped: true,
    });
    await prisma.rule.update({ where, data: { enabled: true } });
    expect((await read()).enabled).toBe(false);
    // An app-only rollback still sends both fields on an explicit member opt-in.
    await prisma.rule.update({
      where,
      data: { organizationRuleMemberEnabled: true, enabled: true },
    });
    expect(await read()).toMatchObject({
      enabled: true,
      organizationRuleAdminStopped: false,
    });
    await admin(false);
    await prisma.rule.updateMany({
      where: { emailAccountId: id, organizationRuleId: { not: null } },
      data: { organizationRuleAdminStopped: true },
    });
    await admin(true);
    expect(await read()).toMatchObject({
      enabled: false,
      organizationRuleMemberEnabled: true,
      organizationRuleAdminStopped: true,
    });
    await member(true);
    expect(await read()).toMatchObject({
      enabled: true,
      organizationRuleAdminStopped: false,
    });
    const before = await prisma.emailAccount.findUniqueOrThrow({ where });
    await member(false);
    expect((await read()).enabled).toBe(false);
    expect(
      (await prisma.emailAccount.findUniqueOrThrow({ where })).rulesRevision,
    ).toBeGreaterThan(before.rulesRevision);
    await Promise.all([admin(false), member(true)]);
    expect((await read()).enabled).toBe(false);
    await prisma.rule.update({ where, data: { enabled: true } });
    expect(await read()).toMatchObject({
      enabled: false,
      organizationRuleMemberEnabled: true,
    });
    await admin(true);
    expect((await read()).enabled).toBe(true);
    await member(false);
    await admin(false);
    await admin(true);
    expect((await read()).enabled).toBe(false);
  });
});

async function cleanup() {
  await prisma.organization.deleteMany({ where });
  await prisma.user.deleteMany({ where });
}

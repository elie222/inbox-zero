import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordAuditEvent } from "@/utils/audit/delivery";
import prisma from "@/utils/__mocks__/prisma";
import { createOrganizationAction } from "@/utils/actions/organization";

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {
    AUTO_ENABLE_ORG_ANALYTICS: false,
  },
}));

vi.mock("@/utils/prisma");
vi.mock("@/utils/audit/delivery", () => ({
  isAuditLoggingEnabled: () => true,
  recordAuditEvent: vi.fn(),
  flushAuditEvents: vi.fn(async () => {}),
}));
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "u1", email: "test@test.com" } })),
}));
vi.mock("@/env", async () => {
  const actual = await vi.importActual<typeof import("@/env")>("@/env");

  return {
    ...actual,
    env: {
      ...actual.env,
      get AUTO_ENABLE_ORG_ANALYTICS() {
        return mockEnv.AUTO_ENABLE_ORG_ANALYTICS;
      },
    },
  };
});

describe("organization actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.AUTO_ENABLE_ORG_ANALYTICS = false;
    (prisma.emailAccount.findUnique as any).mockResolvedValue({
      email: "test@test.com",
      account: { userId: "u1", provider: "google" },
    });
  });

  it("creates organization and owner membership with emailAccountId", async () => {
    prisma.member.findFirst.mockResolvedValue(null);
    prisma.organization.findUnique.mockResolvedValue(null as any);
    prisma.organization.create.mockResolvedValue({
      id: "org_1",
      name: "Acme",
      slug: "acme",
      createdAt: new Date(),
    } as any);

    const result = await createOrganizationAction(
      "ea_1" as any,
      { name: "Acme", slug: "acme" } as any,
    );

    expect(prisma.member.findFirst).toHaveBeenCalledWith({
      where: { emailAccountId: "ea_1" },
      select: { id: true },
    });
    expect(prisma.organization.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          name: "Acme",
          slug: "acme",
          members: {
            create: {
              emailAccountId: "ea_1",
              role: "owner",
              allowOrgAdminAnalytics: false,
            },
          },
        },
      }),
    );
    expect(recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "Member",
        operation: "create",
        status: "success",
        result_count: 1,
      }),
    );
    expect(result?.data).toMatchObject({
      id: "org_1",
      name: "Acme",
      slug: "acme",
    });
  });

  it("enables org analytics for new owner memberships when configured", async () => {
    mockEnv.AUTO_ENABLE_ORG_ANALYTICS = true;
    prisma.member.findFirst.mockResolvedValue(null);
    prisma.organization.findUnique.mockResolvedValue(null as any);
    prisma.organization.create.mockResolvedValue({
      id: "org_1",
      name: "Acme",
      slug: "acme",
      createdAt: new Date(),
    } as any);

    await createOrganizationAction(
      "ea_1" as any,
      { name: "Acme", slug: "acme" } as any,
    );

    expect(prisma.organization.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          name: "Acme",
          slug: "acme",
          members: {
            create: {
              emailAccountId: "ea_1",
              role: "owner",
              allowOrgAdminAnalytics: true,
            },
          },
        },
      }),
    );
  });
});

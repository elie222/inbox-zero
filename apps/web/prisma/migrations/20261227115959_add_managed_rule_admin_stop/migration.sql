-- Release the column lock before reconciling managed rules.
ALTER TABLE "Rule" ADD COLUMN "organizationRuleAdminStopped" BOOLEAN NOT NULL DEFAULT false;

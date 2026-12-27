BEGIN;

-- Install both sides and reconcile existing copies without a window for stale writes.
LOCK TABLE "OrganizationRule", "Rule" IN SHARE ROW EXCLUSIVE MODE;

CREATE FUNCTION derive_managed_rule_enabled() RETURNS trigger AS $$
DECLARE
  org_enabled boolean;
BEGIN
  -- A new copy is invisible to a concurrent admin's UPDATE. Serialize its
  -- insertion with the parent toggle. Existing copies already hold a row
  -- lock, so taking the parent lock there would invert the lock order.
  IF TG_OP = 'INSERT' OR OLD."organizationRuleId" IS DISTINCT FROM NEW."organizationRuleId" THEN
    SELECT enabled INTO STRICT org_enabled FROM "OrganizationRule"
      WHERE id = NEW."organizationRuleId" FOR SHARE;
  ELSE
    SELECT enabled INTO STRICT org_enabled FROM "OrganizationRule"
      WHERE id = NEW."organizationRuleId";
  END IF;
  -- Older admin clients stop all rules by writing enabled alone. An
  -- organization pause must never erase the member's preference.
  IF TG_OP = 'UPDATE' AND OLD.enabled AND NOT NEW.enabled AND org_enabled
     AND NEW."organizationRuleMemberEnabled" IS TRUE THEN
    NEW."organizationRuleAdminStopped" := true;
  END IF;
  NEW.enabled := org_enabled AND NEW."organizationRuleMemberEnabled" IS TRUE
                 AND NOT NEW."organizationRuleAdminStopped";
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER derive_managed_rule_enabled
BEFORE INSERT OR UPDATE OF enabled, "organizationRuleId", "organizationRuleMemberEnabled", "organizationRuleAdminStopped" ON "Rule"
FOR EACH ROW WHEN (NEW."organizationRuleId" IS NOT NULL)
EXECUTE FUNCTION derive_managed_rule_enabled();

CREATE FUNCTION refresh_managed_rule_copies() RETURNS trigger AS $$
BEGIN
  -- Touch every copy, including opted-out ones, to serialize with concurrent
  -- member changes. The BEFORE trigger applies the live member preference.
  UPDATE "Rule" SET enabled = NEW.enabled, "updatedAt" = CURRENT_TIMESTAMP
    WHERE "organizationRuleId" = NEW.id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER refresh_managed_rule_copies
AFTER UPDATE OF enabled ON "OrganizationRule"
FOR EACH ROW WHEN (OLD.enabled IS DISTINCT FROM NEW.enabled)
EXECUTE FUNCTION refresh_managed_rule_copies();

-- UPDATE OF enabled does not fire for a change made by a BEFORE trigger.
CREATE TRIGGER bump_rules_revision_from_member_choice
AFTER UPDATE OF "organizationRuleMemberEnabled", "organizationRuleAdminStopped" ON "Rule"
FOR EACH ROW WHEN (OLD.enabled IS DISTINCT FROM NEW.enabled)
EXECUTE FUNCTION trg_bump_rules_revision_from_rule();

-- Preserve every recorded preference. An otherwise eligible copy that
-- was already off may have been stopped by an administrator.
UPDATE "Rule" r
SET "organizationRuleMemberEnabled" = COALESCE(r."organizationRuleMemberEnabled", r.enabled),
    "organizationRuleAdminStopped" = o.enabled AND NOT r.enabled AND r."organizationRuleMemberEnabled" IS TRUE
FROM "OrganizationRule" o
WHERE r."organizationRuleId" = o.id
  AND (r."organizationRuleMemberEnabled" IS NULL
       OR r.enabled IS DISTINCT FROM (o.enabled AND r."organizationRuleMemberEnabled"));

COMMIT;

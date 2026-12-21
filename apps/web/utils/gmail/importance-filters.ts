import type { gmail_v1 } from "@googleapis/gmail";
import { GmailLabel } from "@/utils/gmail/label";

type Filter = gmail_v1.Schema$Filter;

export type SenderImportancePlan = {
  /** Importance-only filters for exactly this sender: replaced outright. */
  deleteIds: string[];
  /**
   * Filters for exactly this sender that also do other things (a label,
   * skipping the inbox, forwarding). Gmail can't edit a filter, so each is
   * created again without its importance part, then the old one deleted.
   */
  recreate: { oldId: string; filter: Filter }[];
};

/**
 * Which existing Gmail filters a "Move all from <sender> to Important/Other"
 * replaces. Only filters whose sole condition is this sender are touched,
 * and of those only the importance part: a filter with more conditions
 * (a subject, a search, a recipient) is narrower and left alone, and every
 * other action of a sender filter is kept.
 */
export function planSenderImportanceFilters(
  filters: Filter[],
  sender: string,
): SenderImportancePlan {
  const plan: SenderImportancePlan = { deleteIds: [], recreate: [] };
  const target = normalize(sender);
  for (const filter of filters) {
    if (!filter.id) continue;
    if (!isOnlySender(filter.criteria, target)) continue;
    const action = filter.action ?? {};
    const add = action.addLabelIds ?? [];
    const remove = action.removeLabelIds ?? [];
    if (
      !add.includes(GmailLabel.IMPORTANT) &&
      !remove.includes(GmailLabel.IMPORTANT)
    )
      continue;

    const otherAdd = add.filter((id) => id !== GmailLabel.IMPORTANT);
    const otherRemove = remove.filter((id) => id !== GmailLabel.IMPORTANT);
    if (!otherAdd.length && !otherRemove.length && !action.forward) {
      plan.deleteIds.push(filter.id);
      continue;
    }
    plan.recreate.push({
      oldId: filter.id,
      filter: {
        criteria: filter.criteria,
        action: {
          ...(otherAdd.length && { addLabelIds: otherAdd }),
          ...(otherRemove.length && { removeLabelIds: otherRemove }),
          ...(action.forward && { forward: action.forward }),
        },
      },
    });
  }
  return plan;
}

const OTHER_CRITERIA: (keyof gmail_v1.Schema$FilterCriteria)[] = [
  "to",
  "subject",
  "query",
  "negatedQuery",
  "hasAttachment",
  "excludeChats",
  "size",
  "sizeComparison",
];

function isOnlySender(
  criteria: gmail_v1.Schema$FilterCriteria | undefined,
  sender: string,
) {
  if (!criteria?.from || normalize(criteria.from) !== sender) return false;
  return OTHER_CRITERIA.every((key) => !criteria[key]);
}

function normalize(value: string) {
  return value.trim().toLowerCase();
}

import { SafeError } from "@/utils/error";
import { isDuplicateError } from "@/utils/prisma-helpers";
import type {
  UpdateMailSplitBody,
  DeleteMailSplitBody,
} from "@/utils/actions/mail-split.validation";
import { randomUUID } from "node:crypto";
import type { MailSplit } from "@/generated/prisma/client";
import { MailSplitFilterKind } from "@/generated/prisma/enums";
import {
  MAX_SPLIT_FILTERS,
  type MailSplitFilterDraft,
} from "@/utils/split-inbox/split-filters";
import prisma from "@/utils/prisma";
import { lockMailSplits } from "@/utils/split-inbox/split-lock";
import { MAX_MAIL_SPLITS } from "@/utils/split-inbox/split-constants";
import { addSendersToSplitFilters } from "@/utils/split-inbox/split-senders";
import { fallBackWhenNoNotifySplits } from "@/utils/notifications/notification-settings";

type CreateMailSplitResult =
  | ({ status: "created" } & MailSplit)
  | { status: "duplicate" | "limit" };

export async function createMailSplit({
  emailAccountId,
  name,
  matchAll,
  filters,
  hideWhenEmpty = false,
}: {
  emailAccountId: string;
  name: string;
  matchAll: boolean;
  filters: MailSplitFilterDraft[];
  hideWhenEmpty?: boolean;
}) {
  // The id is chosen up front so the split and its conditions can be written in
  // one transaction without a round trip in between.
  const splitId = randomUUID();

  const [, results] = await prisma.$transaction([
    lockMailSplits(emailAccountId),
    prisma.$queryRaw<CreateMailSplitResult[]>`
      WITH split_state AS (
        SELECT
          COUNT(*)::integer AS count,
          COALESCE(MAX("order"), -1)::integer + 1 AS next_order,
          EXISTS (
            SELECT 1
            FROM "MailSplit"
            WHERE "emailAccountId" = ${emailAccountId}
              AND "name" = ${name}
          ) AS name_exists
        FROM "MailSplit"
        WHERE "emailAccountId" = ${emailAccountId}
      ),
      inserted AS (
        INSERT INTO "MailSplit" (
          "id",
          "createdAt",
          "updatedAt",
          "name",
          "matchAll",
          "hideWhenEmpty",
          "order",
          "emailAccountId"
        )
        SELECT
          ${splitId},
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP,
          ${name},
          ${matchAll},
          ${hideWhenEmpty},
          split_state.next_order,
          ${emailAccountId}
        FROM split_state
        WHERE split_state.count < ${MAX_MAIL_SPLITS}
          AND NOT split_state.name_exists
        RETURNING *
      )
      SELECT
        CASE
          WHEN inserted."id" IS NOT NULL THEN 'created'
          WHEN split_state.name_exists THEN 'duplicate'
          ELSE 'limit'
        END AS status,
        inserted.*
      FROM split_state
      LEFT JOIN inserted ON TRUE
    `,
    // Guarded on the split existing, so a rejected insert above (limit reached,
    // duplicate name) can't leave conditions pointing at nothing.
    prisma.$executeRaw`
      INSERT INTO "MailSplitFilter" ("id", "kind", "value", "order", "mailSplitId")
      SELECT
        conditions."id",
        conditions."kind"::"MailSplitFilterKind",
        conditions."value",
        conditions."order",
        ${splitId}
      FROM jsonb_to_recordset(${toFilterRows(filters)}::jsonb)
        AS conditions("id" text, "kind" text, "value" text, "order" integer)
      WHERE EXISTS (SELECT 1 FROM "MailSplit" WHERE "id" = ${splitId})
    `,
  ]);

  return results[0];
}

export function toFilterRows(filters: MailSplitFilterDraft[]) {
  return JSON.stringify(
    filters.map((filter, order) => ({
      id: randomUUID(),
      kind: filter.kind,
      value: filter.value ?? null,
      order,
    })),
  );
}

export async function removeLabelFromMailSplits({
  emailAccountId,
  labelId,
}: {
  emailAccountId: string;
  labelId: string;
}) {
  await prisma.$transaction([
    lockMailSplits(emailAccountId),
    prisma.mailSplit.deleteMany({
      where: {
        emailAccountId,
        filters: {
          some: {},
          every: { kind: MailSplitFilterKind.LABEL, value: labelId },
        },
      },
    }),
    prisma.mailSplit.updateMany({
      where: {
        emailAccountId,
        filters: { some: { kind: MailSplitFilterKind.LABEL, value: labelId } },
      },
      data: { updatedAt: new Date() },
    }),
    prisma.mailSplitFilter.deleteMany({
      where: {
        kind: MailSplitFilterKind.LABEL,
        value: labelId,
        mailSplit: { emailAccountId },
      },
    }),
    fallBackWhenNoNotifySplits(emailAccountId),
  ]);
}

/** Reorder only the selected slots so hidden splits keep their positions. */
export async function reorderMailSplits({
  emailAccountId,
  ids,
}: {
  emailAccountId: string;
  ids: string[];
}) {
  await prisma.$transaction([
    lockMailSplits(emailAccountId),
    prisma.$executeRaw`
      WITH selected AS (
        SELECT "id", "order", "createdAt"
        FROM "MailSplit"
        WHERE "emailAccountId" = ${emailAccountId}
          AND "id" = ANY(${ids}::text[])
      ),
      positions AS (
        SELECT "order", ROW_NUMBER() OVER (ORDER BY "order", "createdAt", "id") AS slot
        FROM selected
      ),
      reordered AS (
        SELECT "id", ROW_NUMBER() OVER (ORDER BY array_position(${ids}::text[], "id")) AS slot
        FROM selected
      )
      UPDATE "MailSplit" split
      SET "order" = positions."order", "updatedAt" = CURRENT_TIMESTAMP
      FROM reordered JOIN positions USING (slot)
      WHERE split."id" = reordered."id"
    `,
  ]);
}

export async function createMailSplitOrThrow({
  emailAccountId,
  name,
  matchAll,
  filters,
  hideWhenEmpty,
}: {
  emailAccountId: string;
  name: string;
  matchAll: boolean;
  filters: MailSplitFilterDraft[];
  hideWhenEmpty?: boolean;
}): Promise<MailSplit> {
  try {
    const result = await createMailSplit({
      emailAccountId,
      name,
      matchAll,
      filters,
      hideWhenEmpty,
    });

    if (!result) {
      throw new SafeError("Could not create split. Please try again.");
    }
    if (result.status !== "created") {
      if (result.status === "duplicate") {
        throw new SafeError(`You already have a "${name}" split.`);
      }
      throw new SafeError(`You can only have ${MAX_MAIL_SPLITS} splits.`);
    }

    const { status: _, ...split } = result;
    return split;
  } catch (error) {
    if (isDuplicateError(error, "name")) {
      throw new SafeError(`You already have a "${name}" split.`);
    }
    throw error;
  }
}

export async function addSendersToMailSplit({
  emailAccountId,
  id,
  senders,
}: {
  emailAccountId: string;
  id: string;
  senders: string[];
}) {
  const result = await planSenderAdditions({ emailAccountId, id, senders });
  if (!result.added.length) return { added: 0 };

  // Appended under the account lock rather than replacing the list read above,
  // so an edit that lands in between (a builder save, another add) isn't undone.
  // The duplicate and limit guards are re-checked against the locked rows.
  const rows = toFilterRows(
    result.added.map((value) => ({ kind: MailSplitFilterKind.FROM, value })),
  );
  const addedIds = (JSON.parse(rows) as { id: string }[]).map((row) => row.id);
  const [, added] = await prisma.$transaction([
    lockMailSplits(emailAccountId),
    prisma.$executeRaw`
      WITH split_state AS (
        SELECT COUNT(*)::integer AS count, COALESCE(MAX("order"), -1)::integer + 1 AS next_order
        FROM "MailSplitFilter" WHERE "mailSplitId" = ${id}
      ), additions AS (
        SELECT additions.*
        FROM jsonb_to_recordset(${rows}::jsonb)
          AS additions("id" text, "kind" text, "value" text, "order" integer)
        WHERE NOT EXISTS (
          SELECT 1 FROM "MailSplitFilter" existing
          WHERE existing."mailSplitId" = ${id}
            AND existing."kind" = 'FROM'
            AND (
              lower(existing."value") = additions."value"
              -- Mirrors matchesSenderFilter: "@domain" covers every address there.
              OR (
                left(existing."value", 1) = '@'
                AND right(additions."value", length(existing."value")) = lower(existing."value")
              )
            )
        )
      )
      INSERT INTO "MailSplitFilter" ("id", "kind", "value", "order", "mailSplitId")
      SELECT additions."id", 'FROM'::"MailSplitFilterKind", additions."value",
        split_state.next_order + ROW_NUMBER() OVER (ORDER BY additions."order") - 1, ${id}
      FROM additions CROSS JOIN split_state
      WHERE EXISTS (
          -- Mirrors canAddSendersToSplit against the locked rows, so a split
          -- changed to "match all" of several conditions since the read above
          -- isn't widened into "match any".
          SELECT 1 FROM "MailSplit" split
          WHERE split."id" = ${id} AND split."emailAccountId" = ${emailAccountId}
            AND split_state.count > 0
            AND (
              NOT split."matchAll"
              OR split_state.count = 1
              OR NOT EXISTS (
                SELECT 1 FROM "MailSplitFilter" other
                WHERE other."mailSplitId" = ${id} AND other."kind" <> 'FROM'
              )
            )
        )
        AND split_state.count + (SELECT COUNT(*) FROM additions) <= ${MAX_SPLIT_FILTERS}
    `,
    // Several conditions under "match all" would match nothing. Only applies
    // when this request added a sender, so a skipped insert changes nothing.
    prisma.$executeRaw`
      UPDATE "MailSplit"
      SET "matchAll" = false, "updatedAt" = CURRENT_TIMESTAMP
      WHERE "id" = ${id}
        AND "emailAccountId" = ${emailAccountId}
        AND EXISTS (
          SELECT 1 FROM "MailSplitFilter"
          WHERE "mailSplitId" = ${id} AND "id" = ANY(${addedIds}::text[])
        )
        AND (SELECT COUNT(*) FROM "MailSplitFilter" WHERE "mailSplitId" = ${id}) > 1
    `,
  ]);

  // The locked guards skipped everything: re-plan against the split as it is
  // now, so a split edited in between reports why rather than "already added".
  if (!added) await planSenderAdditions({ emailAccountId, id, senders });
  return { added };
}

async function planSenderAdditions({
  emailAccountId,
  id,
  senders,
}: {
  emailAccountId: string;
  id: string;
  senders: string[];
}) {
  const split = await prisma.mailSplit.findFirst({
    where: { id, emailAccountId },
    select: {
      name: true,
      matchAll: true,
      filters: {
        select: { kind: true, value: true },
        orderBy: { order: "asc" },
      },
    },
  });
  if (!split) throw new SafeError("Split not found");

  const result = addSendersToSplitFilters(split, senders);
  if (result.status === "incompatible") {
    throw new SafeError(
      `"${split.name}" only shows mail matching all of its conditions, so edit it to add senders.`,
    );
  }
  if (result.status === "limit") {
    throw new SafeError(
      `A split can have at most ${MAX_SPLIT_FILTERS} conditions.`,
    );
  }
  return result;
}

export type MailSplitSnapshot = {
  name: string;
  matchAll: boolean;
  filters: { kind: MailSplitFilterKind; value: string | null }[];
};

export async function updateMailSplit({
  emailAccountId,
  id,
  name,
  filters,
  matchAll,
  hideWhenEmpty,
  expected,
}: UpdateMailSplitBody & {
  emailAccountId: string;
  /** The split as the caller read it before merging in the values it left
   * out. A split that no longer matches it is refused instead of overwritten.
   * Compared under the account lock every split edit takes, so two edits in
   * the same millisecond, or a sender added without touching updatedAt, are
   * still caught. */
  expected?: MailSplitSnapshot;
}) {
  try {
    // One transaction so a split can never end up renamed but still
    // carrying its old conditions. Filters are replaced wholesale rather
    // than diffed: the builder hands back the conditions it is showing, so
    // anything missing from that list was removed.
    const count = await prisma.$transaction(async (tx) => {
      await lockMailSplits(emailAccountId, tx);
      if (expected) {
        const current = await tx.mailSplit.findFirst({
          where: { id, emailAccountId },
          select: {
            name: true,
            matchAll: true,
            filters: {
              orderBy: { order: "asc" },
              select: { kind: true, value: true },
            },
          },
        });
        if (!current || !isSameMailSplit(current, expected)) return 0;
      }
      const { count } = await tx.mailSplit.updateMany({
        where: { id, emailAccountId },
        data: {
          name,
          matchAll,
          ...(hideWhenEmpty === undefined ? {} : { hideWhenEmpty }),
        },
      });
      if (!count) return 0;
      // Scoped through the split's owner, so another account's id can't
      // reach these rows even though `id` is caller-supplied.
      await tx.mailSplitFilter.deleteMany({
        where: { mailSplitId: id, mailSplit: { emailAccountId } },
      });
      await tx.$executeRaw`
        INSERT INTO "MailSplitFilter" ("id", "kind", "value", "order", "mailSplitId")
        SELECT
          conditions."id",
          conditions."kind"::"MailSplitFilterKind",
          conditions."value",
          conditions."order",
          ${id}
        FROM jsonb_to_recordset(${toFilterRows(filters)}::jsonb)
          AS conditions("id" text, "kind" text, "value" text, "order" integer)
      `;
      // A split left with no conditions is All, which cannot notify.
      await fallBackWhenNoNotifySplits(emailAccountId, tx);
      return count;
    });
    if (!count)
      throw new SafeError(
        expected
          ? "Split not found, or it changed while this update ran. Read it again and retry."
          : "Split not found",
      );
  } catch (error) {
    if (isDuplicateError(error, "name")) {
      throw new SafeError(`You already have a "${name}" split.`);
    }
    throw error;
  }
}

function isSameMailSplit(a: MailSplitSnapshot, b: MailSplitSnapshot) {
  return (
    a.name === b.name &&
    a.matchAll === b.matchAll &&
    a.filters.length === b.filters.length &&
    a.filters.every(
      (filter, index) =>
        filter.kind === b.filters[index].kind &&
        (filter.value ?? null) === (b.filters[index].value ?? null),
    )
  );
}

export async function deleteMailSplit({
  emailAccountId,
  id,
}: DeleteMailSplitBody & { emailAccountId: string }) {
  // deleteMany rather than delete so another account's id can never be removed
  const [, { count }, reset] = await prisma.$transaction([
    lockMailSplits(emailAccountId),
    prisma.mailSplit.deleteMany({
      where: { id, emailAccountId, filters: { some: {} } },
    }),
    fallBackWhenNoNotifySplits(emailAccountId),
  ]);
  if (!count) throw new SafeError("Split not found or cannot be removed");
  /** True when this was the last split notifying in Split mode. */
  return { notificationsReset: reset.count > 0 };
}

export async function setMailSplitHideFromAll({
  emailAccountId,
  id,
  hideFromAll,
}: {
  emailAccountId: string;
  id: string;
  hideFromAll: boolean;
}) {
  const [split] = await prisma.mailSplit.updateManyAndReturn({
    where: { id, emailAccountId, filters: { some: {} } },
    data: { hideFromAll },
    select: { id: true, name: true, hideFromAll: true },
  });
  if (!split) throw new SafeError("Split not found or cannot be changed.");
  return split;
}

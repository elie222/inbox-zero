import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { GetMeToZeroAge } from "@/utils/bulk-actions/ages";

/** "Older than …" choices, as Superhuman's Get Me To Zero words them. */
export const GET_ME_TO_ZERO_AGE_LABELS: Record<
  GetMeToZeroAge,
  MessageDescriptor
> = {
  "1d": msg`1 day`,
  "1w": msg`1 week`,
  "2w": msg`2 weeks`,
  "1m": msg`1 month`,
  "3m": msg`3 months`,
  "6m": msg`6 months`,
  "1y": msg`1 year`,
};

import { msg } from "@lingui/core/macro";

export const DATE_WITHIN_OPTIONS = [
  { value: "1d", name: msg`1 day`, days: 1 },
  { value: "3d", name: msg`3 days`, days: 3 },
  { value: "1w", name: msg`1 week`, days: 7 },
  { value: "2w", name: msg`2 weeks`, days: 14 },
  { value: "1m", name: msg`1 month`, days: 30 },
  { value: "2m", name: msg`2 months`, days: 60 },
  { value: "6m", name: msg`6 months`, days: 180 },
  { value: "1y", name: msg`1 year`, days: 365 },
] as const;

export type DateWithin = (typeof DATE_WITHIN_OPTIONS)[number]["value"];

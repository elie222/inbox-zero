import { extractEmailAddress, isValidEmail } from "@/utils/email";

// What a block applies to, and the checks that keep a block from hiding mail
// the user still wants. Pure functions, so the mail screen can grey out
// "Block domain" with the same rule the server enforces.

export type BlockKind = "address" | "domain";

export type BlockTarget = { kind: BlockKind; value: string };

/**
 * Domains that many unrelated people send from. Blocking one would hide mail
 * from everyone with an address there, so only single addresses at these
 * domains can be blocked. An entry ending in ".*" covers every country
 * ending: "yahoo.*" covers yahoo.com, yahoo.co.uk and yahoo.de.
 */
export const SHARED_MAIL_DOMAINS: readonly string[] = [
  // Google
  "gmail.com",
  "googlemail.com",
  // Microsoft
  "outlook.*",
  "hotmail.*",
  "live.*",
  "msn.com",
  "passport.com",
  // Yahoo and AOL
  "yahoo.*",
  "ymail.com",
  "rocketmail.com",
  "aol.*",
  "aim.com",
  // Apple
  "icloud.com",
  "me.com",
  "mac.com",
  // Privacy-focused providers
  "proton.me",
  "protonmail.com",
  "protonmail.ch",
  "pm.me",
  "tutanota.com",
  "tutanota.de",
  "tuta.io",
  "tuta.com",
  "fastmail.com",
  "fastmail.fm",
  "hey.com",
  // German-speaking providers
  "gmx.*",
  "web.de",
  "t-online.de",
  "freenet.de",
  "arcor.de",
  "posteo.de",
  "posteo.net",
  "mailbox.org",
  "bluewin.ch",
  "a1.net",
  // Other European providers
  "orange.fr",
  "wanadoo.fr",
  "free.fr",
  "sfr.fr",
  "laposte.net",
  "libero.it",
  "virgilio.it",
  "tiscali.it",
  "seznam.cz",
  "wp.pl",
  "o2.pl",
  "onet.pl",
  "interia.pl",
  "btinternet.com",
  "sky.com",
  "virginmedia.com",
  "ntlworld.com",
  "talktalk.net",
  "ziggo.nl",
  "kpnmail.nl",
  "telenet.be",
  "skynet.be",
  // North American internet providers
  "comcast.net",
  "verizon.net",
  "att.net",
  "sbcglobal.net",
  "bellsouth.net",
  "charter.net",
  "cox.net",
  "earthlink.net",
  "shaw.ca",
  "rogers.com",
  "sympatico.ca",
  // Other large webmail services
  "mail.com",
  "email.com",
  "usa.com",
  "zoho.com",
  "zohomail.com",
  "yandex.*",
  "ya.ru",
  "mail.ru",
  "inbox.ru",
  "bk.ru",
  "list.ru",
  "rambler.ru",
  "qq.com",
  "163.com",
  "126.com",
  "yeah.net",
  "sina.com",
  "naver.com",
  "daum.net",
  "hanmail.net",
  "rediffmail.com",
  "bigpond.com",
  "optusnet.com.au",
  "uol.com.br",
  "bol.com.br",
  "terra.com.br",
];

const DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export function isSharedMailDomain(domain: string): boolean {
  const normalized = normalizeDomain(domain);
  if (!normalized) return false;
  const firstLabel = normalized.split(".")[0];
  return SHARED_MAIL_DOMAINS.some((entry) =>
    entry.endsWith(".*")
      ? firstLabel === entry.slice(0, -2)
      : normalized === entry,
  );
}

/**
 * Whether a block on `domain` that matches "@domain" as text (Outlook) would
 * also catch a shared mail domain: "gmail.co" catches gmail.com. A wildcard
 * entry needs no check here: a domain with a dot that is a prefix of
 * "yahoo.com" starts with "yahoo.", which isSharedMailDomain already refuses.
 */
function catchesSharedMailDomain(domain: string): boolean {
  return SHARED_MAIL_DOMAINS.some(
    (entry) => !entry.endsWith(".*") && entry.startsWith(domain),
  );
}

export function getEmailDomain(email: string): string {
  const address = extractEmailAddress(email).toLowerCase();
  const at = address.lastIndexOf("@");
  return at > 0 ? address.slice(at + 1) : "";
}

/** The `from` a provider filter matches on: the address, or "@domain". */
export function toFilterFrom(target: BlockTarget): string {
  return target.kind === "domain" ? `@${target.value}` : target.value;
}

export type BlockTargetResult =
  | { ok: true; target: BlockTarget }
  | {
      ok: false;
      reason: "invalid_address" | "invalid_domain" | "shared_domain" | "own";
      message: string;
    };

/**
 * Reads what the user asked to block. `kind: "domain"` accepts a domain,
 * "@domain" or an address (whose domain is used); `kind: "address"` needs an
 * address, optionally as "Name <address>". Without a kind, an input with a
 * local part is an address and one without is a domain.
 *
 * `ownEmail` refuses blocking the account's own address or domain, which
 * would send the user's own and colleagues' mail out of the inbox.
 *
 * `matchesLongerDomains` is set for providers whose domain block matches
 * "@domain" as text (Outlook). A domain that is the start of a shared mail
 * domain or of the account's own domain is then refused too, because the
 * block would also catch it ("gmail.co" catches gmail.com).
 */
export function parseBlockTarget(
  input: string,
  {
    kind,
    ownEmail,
    matchesLongerDomains = false,
  }: {
    kind?: BlockKind;
    ownEmail?: string | null;
    matchesLongerDomains?: boolean;
  } = {},
): BlockTargetResult {
  const trimmed = input.trim();
  const address = extractEmailAddress(trimmed).toLowerCase();
  const isAddress = Boolean(address) && isValidEmail(address);
  const resolvedKind: BlockKind =
    kind ?? (isAddress && !trimmed.startsWith("@") ? "address" : "domain");

  const ownAddress = ownEmail
    ? extractEmailAddress(ownEmail).toLowerCase()
    : "";
  const ownDomain = ownEmail ? getEmailDomain(ownEmail) : "";

  if (resolvedKind === "address") {
    if (!isAddress) {
      return {
        ok: false,
        reason: "invalid_address",
        message: `"${trimmed}" is not an email address.`,
      };
    }
    if (ownAddress && address === ownAddress) {
      return {
        ok: false,
        reason: "own",
        message: "You can't block your own address.",
      };
    }
    return { ok: true, target: { kind: "address", value: address } };
  }

  const domain = isAddress ? getEmailDomain(address) : normalizeDomain(trimmed);
  if (!domain || !DOMAIN_PATTERN.test(domain)) {
    return {
      ok: false,
      reason: "invalid_domain",
      message: `"${trimmed}" is not a domain.`,
    };
  }
  if (isSharedMailDomain(domain)) {
    return {
      ok: false,
      reason: "shared_domain",
      message: `${domain} is a shared mail domain. Block the address instead.`,
    };
  }
  if (matchesLongerDomains && catchesSharedMailDomain(domain)) {
    return {
      ok: false,
      reason: "shared_domain",
      message: `Blocking ${domain} here would also block a shared mail domain that starts with it. Block the address instead.`,
    };
  }
  if (ownDomain && domain === ownDomain) {
    return {
      ok: false,
      reason: "own",
      message: `You can't block your own domain, ${domain}.`,
    };
  }
  if (matchesLongerDomains && ownDomain?.startsWith(domain)) {
    return {
      ok: false,
      reason: "own",
      message: `Blocking ${domain} here would also block your own domain, ${ownDomain}.`,
    };
  }
  return { ok: true, target: { kind: "domain", value: domain } };
}

/** The block that covers this sender, if any: its address or its domain. */
export function findBlockForSender<T extends BlockTarget>(
  blocks: readonly T[],
  sender: string,
): T | undefined {
  const address = extractEmailAddress(sender).toLowerCase();
  if (!address) return;
  const domain = getEmailDomain(address);
  return (
    blocks.find(
      (block) => block.kind === "address" && block.value === address,
    ) ??
    blocks.find((block) => block.kind === "domain" && block.value === domain)
  );
}

function normalizeDomain(input: string) {
  return input.trim().toLowerCase().replace(/^@+/, "").replace(/\.$/, "");
}

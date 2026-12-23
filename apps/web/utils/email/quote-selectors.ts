export const QUOTE_CONTAINER_SELECTOR =
  ".gmail_quote_container, div.gmail_quote, .yahoo_quoted, blockquote[type='cite']";

// These headers introduce quoted siblings as well as nested content.
export const QUOTE_HEADER_SELECTOR =
  'div[id$="divRplyFwdMsg"], div[id$="appendonsend"], .moz-cite-prefix';

export const QUOTED_CONTENT_SELECTOR = `${QUOTE_CONTAINER_SELECTOR}, ${QUOTE_HEADER_SELECTOR}`;

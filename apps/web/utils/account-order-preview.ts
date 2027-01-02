export function acceptsAccountOrder(
  firstRead: number | undefined,
  readId: number,
  interrupted: boolean,
  sameAccounts: boolean,
) {
  return (
    !interrupted &&
    sameAccounts &&
    firstRead !== undefined &&
    readId >= firstRead
  );
}

export function retireAccountPreview<T>(
  current: { key: T; firstRead?: number },
  event: { kind: "settle"; key: T } | { kind: "confirmation"; readId: number },
) {
  if (event.kind === "settle") return current.key === event.key;
  return current.firstRead !== undefined && event.readId >= current.firstRead;
}

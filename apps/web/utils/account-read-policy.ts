export function isCurrentAccountRead<T>(inflight: T | null, request: T) {
  return inflight === request;
}

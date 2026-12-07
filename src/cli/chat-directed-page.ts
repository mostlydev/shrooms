// Independent of the read/ack cursor: even an event that was not addressed
// to this console need not be checked again for inline display.
export function readDirectedChatPage<T extends { event_seq: number }>(
  after: number,
  observedHead: number | undefined,
  read: (after: number, limit: number) => T[]
): { events: T[]; scannedThrough: number } {
  if (observedHead !== undefined && observedHead <= after) return { events: [], scannedThrough: after };
  const limit = 50;
  const events = read(after, limit);
  const lastMatch = events.at(-1)?.event_seq ?? after;
  // A full page may have more matches behind it. On a partial page, we know
  // everything through the head sampled before the query was examined.
  return {
    events,
    scannedThrough: events.length >= limit ? lastMatch : Math.max(lastMatch, observedHead ?? after)
  };
}

// Reverse the delta encoding of /agent/complete requests in journal.ts.
// A delta may depend on a truncated request even when it has no cuts of its own.
type Records = Array<Record<string, any>>;

export function decodeRequests(records: Records) {
  const whole = new Map<number, Record<string, unknown>>();
  const notWhole = new Set<number>();
  let previous: number | undefined;
  let last: Record<string, any> | undefined;

  for (const record of records) {
    if (record.kind !== "call" || record.endpoint !== "/agent/complete") continue;
    if (!Array.isArray(record.request?.messages)) {
      // Only a cut can hide a request that would have become the next base.
      if (record.cuts) {
        last = undefined;
        previous = record.seq;
        notWhole.add(record.seq);
      }
      continue;
    }
    const { messagesBefore = 0, unchanged = [], messages, ...others } = record.request;
    const depends = messagesBefore > 0 || unchanged.length > 0;
    if (record.cuts || (depends && previous !== undefined && notWhole.has(previous))) notWhole.add(record.seq);

    const request: Record<string, any> = { ...others };
    for (const name of unchanged) if (last?.[name] !== undefined) request[name] = last[name];
    request.messages = [...(last?.messages ?? []).slice(0, messagesBefore), ...messages];
    whole.set(record.seq, request);
    previous = record.seq;
    last = request;
  }
  return { whole, notWhole };
}

/** Reconstruct model requests by call sequence, as far as the journal kept them. */
export function requestsWhole(records: Records): Map<number, Record<string, unknown>> {
  return decodeRequests(records).whole;
}

export function requestsNotWhole(records: Records): Set<number> {
  return decodeRequests(records).notWhole;
}

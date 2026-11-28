/** The longest delay a timer can be given; a longer one fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Run `fn` once if `signal` is already aborted or when it aborts, and return
 * a cleanup function that detaches the listener.
 */
export function onAbort(signal: AbortSignal | undefined, fn: () => void): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    fn();
    return () => {};
  }
  signal.addEventListener("abort", fn, { once: true });
  return () => signal.removeEventListener("abort", fn);
}

/** Go no further where `signal` is aborted. (The system's own `throwIfAborted` says it in other words.) */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("Aborted");
}

/**
 * Reject as soon as `signal` is aborted, whether or not `work` itself notices.
 * What `work` goes on to do after that is no longer waited for.
 */
export function rejectOnAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const off = onAbort(signal, () => reject(new Error("Aborted")));
    work.then(
      value => { off(); resolve(value); },
      err => { off(); reject(err); },
    );
  });
}

/** Wait for `work`, but no longer than `ms`. (What becomes of it is not asked.) */
export async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let giveUp: NodeJS.Timeout | undefined;
  await Promise.race([work.catch(() => {}), new Promise(resolve => { giveUp = setTimeout(resolve, ms); })]);
  clearTimeout(giveUp);
}

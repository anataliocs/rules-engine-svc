import { Logger } from '@nestjs/common';
import {
  catchError,
  defer,
  distinctUntilChanged,
  EMPTY,
  mergeMap,
  MonoTypeOperatorFunction,
  Observable,
  retry,
  share,
  shareReplay,
  timer,
} from 'rxjs';

/**
 * Build a polling stream that every consumer shares: SSE controllers, and
 * services that combine several feeds. Build it once per topic (in the
 * service's constructor) and expose the same Observable to every consumer.
 *
 * - `timer(0, intervalMs)`: poll immediately, then every interval.
 * - `catchError` per poll: a failed request is logged and skipped, so a
 *   transient API error does not end every consumer's stream.
 * - `distinctUntilChanged(key)`: emit only when `key(data)` changes. Memory
 *   stays bounded, unlike `distinct`.
 * - `shareReplay({ bufferSize: 1, refCount: true })`: one poll for all
 *   consumers. A consumer that subscribes mid-stream gets the latest value
 *   immediately, and polling stops once the last consumer unsubscribes.
 *
 * @param fetch  one poll, e.g. an SDK call mapped to a DTO
 * @param key  what counts as a change, e.g. `(d) => d.price`
 */
export function sharedPollingStream<DataType>(
  fetch: () => Promise<DataType>,
  key: (data: DataType) => unknown,
  intervalMs: number,
  logger: Logger,
): Observable<DataType> {
  return timer(0, intervalMs).pipe(
    mergeMap((n) =>
      defer(fetch).pipe(
        catchError((err: Error) => {
          logger.warn(`Poll ${n} failed: ${err.message}`);
          return EMPTY;
        }),
      ),
    ),
    distinctUntilChanged((prev, curr) => key(prev) === key(curr)),
    shareReplay({ bufferSize: 1, refCount: true }),
  );
}

/**
 * Build a push stream that every consumer shares, from a `source` that emits
 * whenever the upstream pushes (e.g. an on-chain event subscription). Build
 * it once per topic (in the service's constructor) and expose the same
 * Observable to every consumer.
 *
 * - `retry` with exponential backoff (`retryBaseMs` doubling, capped at
 *   `retryMaxMs`, reset once a value arrives): when `source` errors (e.g. its
 *   connection dropped), it is resubscribed instead of ending every
 *   consumer's stream. `source` should start with a fresh snapshot, which
 *   fills any gap.
 * - `distinctUntilChanged(key)`: emit only when `key(data)` changes. It sits
 *   after `retry`, so a snapshot taken on resubscribe that repeats the last
 *   value is suppressed too.
 * - `shareReplay({ bufferSize: 1, refCount: true })`: one upstream
 *   subscription for all consumers. A consumer that subscribes mid-stream
 *   gets the latest value immediately, and the upstream subscription ends
 *   once the last consumer unsubscribes.
 *
 * @param source  a cold Observable that subscribes to the upstream
 * @param key  what counts as a change, e.g. `(d) => d.price`
 */
export function sharedEventStream<DataType>(
  source: Observable<DataType>,
  key: (data: DataType) => unknown,
  retryBaseMs: number,
  retryMaxMs: number,
  logger: Logger,
): Observable<DataType> {
  return source.pipe(
    retryWithBackoff(retryBaseMs, retryMaxMs, logger),
    distinctUntilChanged((prev, curr) => key(prev) === key(curr)),
    shareReplay({ bufferSize: 1, refCount: true }),
  );
}

/**
 * Build a push stream of increments (e.g. trade volume) that every consumer
 * shares, where every value counts once: unlike `sharedEventStream`, there
 * is no change detection (two identical trades are two trades) and nothing
 * is replayed (a late consumer gets only what happens after it subscribes).
 *
 * - `retry` with exponential backoff, as in `sharedEventStream`. Values
 *   pushed while disconnected are missed: `source` has no snapshot to
 *   refill them.
 * - `share()`: one upstream subscription for all consumers, ended once the
 *   last one unsubscribes.
 */
export function sharedLiveStream<DataType>(
  source: Observable<DataType>,
  retryBaseMs: number,
  retryMaxMs: number,
  logger: Logger,
): Observable<DataType> {
  return source.pipe(
    retryWithBackoff(retryBaseMs, retryMaxMs, logger),
    share(),
  );
}

/**
 * Resubscribe when the source errors, after `retryBaseMs` doubling per
 * failed attempt up to `retryMaxMs`, reset once a value arrives.
 */
export function retryWithBackoff<DataType>(
  retryBaseMs: number,
  retryMaxMs: number,
  logger: Logger,
): MonoTypeOperatorFunction<DataType> {
  return retry({
    resetOnSuccess: true,
    delay: (err: Error, attempt) => {
      const ms = Math.min(retryBaseMs * 2 ** (attempt - 1), retryMaxMs);
      logger.warn(
        `Stream failed: ${err.message}. Resubscribing in ${ms} ms (attempt ${attempt})`,
      );
      return timer(ms);
    },
  });
}

import { Logger } from '@nestjs/common';
import {
  catchError,
  distinctUntilChanged,
  EMPTY,
  map,
  mergeMap,
  Observable,
  retry,
  shareReplay,
  timer,
} from 'rxjs';
import { toMessageEvent } from './message-utils';

/**
 * Build a polling SSE stream that every client shares. Build it once per
 * topic (in the controller's constructor) and return the same Observable from
 * the `@Sse` handler.
 *
 * - `timer(0, intervalMs)`: poll immediately, then every interval. Ticks are
 *   0, 1, 2… and become the SSE event `id`s. (`interval().pipe(startWith(0))`
 *   would emit tick 0 twice and produce duplicate ids.)
 * - `catchError` per poll: a failed request is logged and skipped, so a
 *   transient API error does not end every client's stream.
 * - `distinctUntilChanged(key)`: emit only when `key(data)` changes. Memory
 *   stays bounded, unlike `distinct`.
 * - `shareReplay({ bufferSize: 1, refCount: true })`: one poll for all
 *   clients. A client that connects mid-stream gets the latest event
 *   immediately, and polling stops once the last client disconnects.
 *
 * @param fetch  usually `service.subscribeToXForSse()`
 * @param key  what counts as a change, e.g. `(d) => d.price`
 */
export function sharedPollingSseStream<DataType>(
  fetch: (n: number) => Observable<MessageEvent<DataType>>,
  key: (data: DataType) => unknown,
  intervalMs: number,
  logger: Logger,
): Observable<MessageEvent<DataType>> {
  return timer(0, intervalMs).pipe(
    mergeMap((n) =>
      fetch(n).pipe(
        catchError((err: Error) => {
          logger.warn(`Poll ${n} failed: ${err.message}`);
          return EMPTY;
        }),
      ),
    ),
    distinctUntilChanged((prev, curr) => key(prev.data) === key(curr.data)),
    shareReplay({ bufferSize: 1, refCount: true }),
  );
}

/**
 * Build a push SSE stream that every client shares, from a `source` that
 * emits whenever the upstream pushes (e.g. an on-chain event subscription).
 * Build it once per topic (in the controller's constructor) and return the
 * same Observable from the `@Sse` handler.
 *
 * - `retry` with exponential backoff (`retryBaseMs` doubling, capped at
 *   `retryMaxMs`, reset once a value arrives): when `source` errors (e.g. its
 *   connection dropped), it is resubscribed instead of ending every client's
 *   stream. `source` should start with a fresh snapshot, which fills any gap.
 * - `distinctUntilChanged(key)`: emit only when `key(data)` changes. It sits
 *   after `retry`, so a snapshot taken on resubscribe that repeats the last
 *   value is suppressed too.
 * - `map` to a `MessageEvent` whose `id` counts emitted events: 0, 1, 2…
 * - `shareReplay({ bufferSize: 1, refCount: true })`: one upstream
 *   subscription for all clients. A client that connects mid-stream gets the
 *   latest event immediately, and the upstream subscription ends once the
 *   last client disconnects.
 *
 * @param source  usually `service.subscribeToXForSse()`
 * @param key  what counts as a change, e.g. `(d) => d.price`
 */
export function sharedEventSseStream<DataType>(
  source: Observable<DataType>,
  key: (data: DataType) => unknown,
  retryBaseMs: number,
  retryMaxMs: number,
  logger: Logger,
): Observable<MessageEvent<DataType>> {
  return source.pipe(
    retry({
      resetOnSuccess: true,
      delay: (err: Error, attempt) => {
        const ms = Math.min(retryBaseMs * 2 ** (attempt - 1), retryMaxMs);
        logger.warn(
          `Stream failed: ${err.message}. Resubscribing in ${ms} ms (attempt ${attempt})`,
        );
        return timer(ms);
      },
    }),
    distinctUntilChanged((prev, curr) => key(prev) === key(curr)),
    map((data, n) => toMessageEvent(n, data)),
    shareReplay({ bufferSize: 1, refCount: true }),
  );
}

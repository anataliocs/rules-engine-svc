import { Logger } from '@nestjs/common';
import {
  catchError,
  distinctUntilChanged,
  EMPTY,
  mergeMap,
  Observable,
  shareReplay,
  timer,
} from 'rxjs';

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

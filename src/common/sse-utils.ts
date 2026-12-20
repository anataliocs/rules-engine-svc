import { map, Observable, share, shareReplay } from 'rxjs';

import { toMessageEvent } from './message-utils';

/**
 * Serve a data stream (usually a service's shared stream, see
 * `stream-utils.ts`) as SSE `MessageEvent`s. Build it once per endpoint (in
 * the controller's constructor) and return the same Observable from the
 * `@Sse` handler.
 *
 * - `map` to a `MessageEvent` whose `id` counts the events sent: 0, 1, 2…
 * - shared: every client sees the same ids, and the subscription to
 *   `source` ends once the last client disconnects. With `replayLatest`
 *   (the default, for states such as prices), a client that connects
 *   mid-stream gets the latest event immediately. Turn it off for
 *   increments such as trade volume, which a late client must not see.
 */
export function sharedSseStream<DataType>(
  source: Observable<DataType>,
  { replayLatest = true }: { replayLatest?: boolean } = {},
): Observable<MessageEvent<DataType>> {
  return source.pipe(
    map((data, n) => toMessageEvent(n, data)),
    replayLatest ? shareReplay({ bufferSize: 1, refCount: true }) : share(),
  );
}

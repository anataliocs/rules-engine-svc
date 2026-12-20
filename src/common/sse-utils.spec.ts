import { Subject } from 'rxjs';

import { sharedSseStream } from './sse-utils';

type Event = { type: string; id: number; data: string; retry: number };

describe('sharedSseStream', () => {
  it('wraps each value in an SSE MessageEvent, numbering them from 0', () => {
    const source = new Subject<string>();
    const events: unknown[] = [];
    const sub = sharedSseStream(source).subscribe((e) => events.push(e));

    source.next('a');
    source.next('b');

    expect(events).toEqual([
      { type: 'message', id: 0, data: 'a', retry: 0 },
      { type: 'message', id: 1, data: 'b', retry: 0 },
    ]);
    sub.unsubscribe();
  });

  it('gives every client the same ids and replays the latest event to a late one', () => {
    const source = new Subject<string>();
    const sse$ = sharedSseStream(source);
    const first: number[] = [];
    const a = sse$.subscribe((e) => first.push((e as unknown as Event).id));
    source.next('a');
    source.next('b');

    const late: Event[] = [];
    const b = sse$.subscribe((e) => late.push(e as unknown as Event));
    source.next('c');

    expect(first).toEqual([0, 1, 2]);
    expect(late.map(({ id, data }) => [id, data])).toEqual([
      [1, 'b'],
      [2, 'c'],
    ]);
    expect(source.observed).toBe(true);
    a.unsubscribe();
    b.unsubscribe();
    expect(source.observed).toBe(false);
  });
});

import { Logger } from '@nestjs/common';
import { Observable, Subscriber } from 'rxjs';

import { sharedEventStream, sharedPollingStream } from './stream-utils';

const INTERVAL = 1000;

describe('sharedPollingStream', () => {
  let logger: { warn: jest.Mock };

  beforeEach(() => {
    jest.useFakeTimers();
    logger = { warn: jest.fn() };
  });

  afterEach(() => jest.useRealTimers());

  const stream = (fetch: () => Promise<string>) =>
    sharedPollingStream(
      fetch,
      (price) => price,
      INTERVAL,
      logger as unknown as Logger,
    );

  it('polls at once and then every interval, emitting only changes and skipping failed polls', async () => {
    const fetch = jest
      .fn<Promise<string>, []>()
      .mockResolvedValueOnce('1650')
      .mockResolvedValueOnce('1650') // unchanged
      .mockRejectedValueOnce(new Error('503')) // failed
      .mockResolvedValueOnce('1651');
    const seen: string[] = [];

    const sub = stream(fetch).subscribe((price) => seen.push(price));
    await jest.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(['1650']);
    await jest.advanceTimersByTimeAsync(INTERVAL * 3);

    expect(seen).toEqual(['1650', '1651']);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(logger.warn).toHaveBeenCalledWith('Poll 2 failed: 503');
    sub.unsubscribe();
  });

  it('shares one poll between consumers, replays the latest value, and stops once the last one leaves', async () => {
    const fetch = jest.fn(() => Promise.resolve('1650'));
    const prices$ = stream(fetch);

    const a = prices$.subscribe();
    await jest.advanceTimersByTimeAsync(0);
    const late: string[] = [];
    const b = prices$.subscribe((price) => late.push(price));
    expect(late).toEqual(['1650']); // replayed at once, no new poll
    expect(fetch).toHaveBeenCalledTimes(1);

    a.unsubscribe();
    b.unsubscribe();
    await jest.advanceTimersByTimeAsync(INTERVAL * 5);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('sharedEventStream', () => {
  let logger: { warn: jest.Mock };
  /** The upstream subscribers, one per (re)subscription. */
  let upstreams: Subscriber<string>[];
  let source: Observable<string>;

  beforeEach(() => {
    jest.useFakeTimers();
    logger = { warn: jest.fn() };
    upstreams = [];
    source = new Observable<string>((subscriber) => {
      upstreams.push(subscriber);
    });
  });

  afterEach(() => jest.useRealTimers());

  const stream = () =>
    sharedEventStream(
      source,
      (price) => price,
      1000,
      4000,
      logger as unknown as Logger,
    );

  it('resubscribes after an error with exponential backoff, capped, and reset by a value', async () => {
    const seen: string[] = [];
    const sub = stream().subscribe((price) => seen.push(price));

    const fail = () => upstreams[upstreams.length - 1].error(new Error('ws'));
    fail();
    await jest.advanceTimersByTimeAsync(999);
    expect(upstreams).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(upstreams).toHaveLength(2); // after 1000 ms
    fail();
    await jest.advanceTimersByTimeAsync(2000);
    expect(upstreams).toHaveLength(3); // after 2000 ms
    fail();
    await jest.advanceTimersByTimeAsync(4000);
    expect(upstreams).toHaveLength(4); // after 4000 ms
    fail();
    await jest.advanceTimersByTimeAsync(4000);
    expect(upstreams).toHaveLength(5); // capped at 4000 ms

    upstreams[4].next('1650'); // a value resets the backoff
    fail();
    await jest.advanceTimersByTimeAsync(1000);
    expect(upstreams).toHaveLength(6);
    expect(seen).toEqual(['1650']);
    expect(logger.warn).toHaveBeenCalledWith(
      'Stream failed: ws. Resubscribing in 4000 ms (attempt 4)',
    );
    sub.unsubscribe();
  });

  it('does not repeat a value that a resubscribed source starts with', async () => {
    const seen: string[] = [];
    const sub = stream().subscribe((price) => seen.push(price));

    upstreams[0].next('1650');
    upstreams[0].error(new Error('ws'));
    await jest.advanceTimersByTimeAsync(1000);
    upstreams[1].next('1650'); // fresh snapshot, same value
    upstreams[1].next('1651');

    expect(seen).toEqual(['1650', '1651']);
    sub.unsubscribe();
  });

  it('shares one upstream subscription and ends it once the last consumer leaves', () => {
    const prices$ = stream();
    const a = prices$.subscribe();
    upstreams[0].next('1650');
    const late: string[] = [];
    const b = prices$.subscribe((price) => late.push(price));

    expect(upstreams).toHaveLength(1);
    expect(late).toEqual(['1650']);

    a.unsubscribe();
    expect(upstreams[0].closed).toBe(false);
    b.unsubscribe();
    expect(upstreams[0].closed).toBe(true);
  });
});

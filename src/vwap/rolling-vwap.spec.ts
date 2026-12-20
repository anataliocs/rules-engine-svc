import { Subject } from 'rxjs';

import { PriceSource } from '../common/dto/price-update';
import { VolumeTick } from './dto/volume-tick';
import {
  RollingVwap,
  rollingVwap,
  RollingVwapWindow,
  toRollingVwapDto,
} from './rolling-vwap';
import { ETH, fromRaw, USDC, volumeFields } from './volume-math';

const WINDOW_MS = 60_000;
const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const eth = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;
/** Raw USDC per ETH, as `RollingVwap.price`. */
const price = (n: number) => usdc(n);

/** A volume tick of `ethAmount` ETH at `at` USDC per ETH. */
function tick(
  source: PriceSource,
  ethAmount: number,
  at: number,
  event: VolumeTick['event'] = 'Swap',
): VolumeTick {
  return {
    source,
    pair: 'ETH/USDC',
    event,
    ...volumeFields({ base: eth(ethAmount), quote: usdc(ethAmount * at) }),
    estimated: source === 'coinbase',
    blockNumber: null,
    transactionHash: null,
    logIndex: null,
    candleStart: null,
    timestamp: '2026-12-01T00:00:00.000Z',
  };
}

describe('RollingVwapWindow', () => {
  it('is Σ USDC / Σ ETH across every source, as a bigint, with each source apart', () => {
    const w = new RollingVwapWindow(WINDOW_MS);
    w.add(tick('coinbase', 1, 2000), 0);
    w.add(tick('uniswap-v3', 3, 2100), 1);
    w.add(tick('uniswap-v4', 0, 0, 'ModifyLiquidity'), 2); // weighs nothing

    const v = w.volume();
    // (2000·1 + 2100·3) / 4
    expect(v.price).toBe(price(2075));
    expect(v).toMatchObject({
      baseVolume: eth(4),
      quoteVolume: usdc(8300),
      trades: 2,
    });
    expect(v.sources['coinbase'].price).toBe(price(2000));
    expect(v.sources['uniswap-v3']).toEqual({
      baseVolume: eth(3),
      quoteVolume: usdc(6300),
      trades: 1,
      price: price(2100),
    });
    expect(v.sources['uniswap-v4']).toEqual({
      baseVolume: 0n,
      quoteVolume: 0n,
      trades: 0,
      price: null,
    });
  });

  it('keeps a trade from when it was seen until windowMs later, excluded', () => {
    const w = new RollingVwapWindow(WINDOW_MS);
    w.add(tick('uniswap-v2', 1, 2000), 1000);
    expect(w.nextExpiry()).toBe(1000 + WINDOW_MS);

    w.evict(1000 + WINDOW_MS - 1);
    expect(w.volume().trades).toBe(1);
    w.evict(1000 + WINDOW_MS);
    expect(w.volume()).toMatchObject({
      trades: 0,
      baseVolume: 0n,
      price: null,
    });
    expect(w.nextExpiry()).toBeUndefined();
  });

  it('evicts what expired before adding', () => {
    const w = new RollingVwapWindow(WINDOW_MS);
    w.add(tick('uniswap-v2', 1, 1000), 0);
    w.add(tick('uniswap-v2', 1, 3000), WINDOW_MS);
    expect(w.volume().price).toBe(price(3000));
  });

  it('rounds the price down to 10⁻⁶ USDC', () => {
    const w = new RollingVwapWindow(WINDOW_MS);
    // 1000 USDC for 3 ETH: 333.333333… USDC per ETH
    w.add({ ...tick('uniswap-v3', 3, 0), quoteVolume: '1000.000000' }, 0);
    expect(w.volume().price).toBe(333_333333n);
  });

  it('keeps its running sums exact as thousands of trades come and go', () => {
    const w = new RollingVwapWindow(WINDOW_MS);
    const sources: PriceSource[] = ['coinbase', 'uniswap-v2', 'uniswap-v3'];
    const added: { at: number; t: VolumeTick }[] = [];
    for (let i = 0; i < 5000; i++) {
      // 100 ms apart: 500 s of trades through a 60 s window.
      const t = tick(sources[i % 3], 0.1 + (i % 7), 1900 + (i % 200));
      const at = i * 100;
      w.add(t, at);
      added.push({ at, t });
      const v = w.volume();

      // A weighted average lies between its parts.
      const parts = Object.values(v.sources)
        .map((s) => s.price)
        .filter((x): x is bigint => x !== null);
      const [first, ...rest] = parts;
      const min = rest.reduce((a, b) => (a < b ? a : b), first);
      const max = rest.reduce((a, b) => (a > b ? a : b), first);
      expect(v.price! >= min && v.price! <= max).toBe(true);

      if (i % 250 === 0) {
        // The running sums match a sum over the trades still in the window.
        const inWindow = added.filter((e) => e.at > at - WINDOW_MS);
        const fresh = new RollingVwapWindow(WINDOW_MS);
        inWindow.forEach((e) => fresh.add(e.t, at));
        expect(v).toEqual(fresh.volume());
        expect(v.trades).toBe(Math.min(i + 1, WINDOW_MS / 100));
      }
    }
    w.evict(5000 * 100 + WINDOW_MS);
    expect(w.volume()).toMatchObject({
      baseVolume: 0n,
      quoteVolume: 0n,
      trades: 0,
      price: null,
    });
  });

  it('refuses a window that is not a positive whole number of ms', () => {
    expect(() => new RollingVwapWindow(0)).toThrow('positive integer');
    expect(() => new RollingVwapWindow(1.5)).toThrow('positive integer');
  });
});

describe('rollingVwap', () => {
  let ticks: Subject<VolumeTick>;
  let seen: RollingVwap[];
  const T0 = Date.parse('2026-12-01T00:00:00.000Z');

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(T0);
    ticks = new Subject<VolumeTick>();
    seen = [];
  });

  afterEach(() => jest.useRealTimers());

  const subscribe = () =>
    ticks.pipe(rollingVwap(WINDOW_MS)).subscribe((v) => seen.push(v));

  it('starts with an empty window', () => {
    const sub = subscribe();
    expect(seen).toEqual([
      expect.objectContaining({
        pair: 'ETH/USDC',
        trigger: 'start',
        tick: null,
        price: null,
        trades: 0,
        windowMs: WINDOW_MS,
        windowStart: T0 - WINDOW_MS,
        windowEnd: T0,
        windowComplete: false,
      }),
    ]);
    sub.unsubscribe();
  });

  it('appends the composite VWAP to every volume tick, from any source', () => {
    const sub = subscribe();
    const a = tick('coinbase', 1, 2000);
    const b = tick('uniswap-v4', 3, 2100);
    const mint = tick('uniswap-v2', 0, 0, 'Mint');
    ticks.next(a);
    jest.advanceTimersByTime(1000);
    ticks.next(b);
    ticks.next(mint);
    sub.unsubscribe();

    expect(
      seen.slice(1).map((v) => [v.trigger, v.tick, v.price, v.trades]),
    ).toEqual([
      ['tick', a, price(2000), 1],
      ['tick', b, price(2075), 2],
      ['tick', mint, price(2075), 2], // volume 0: the VWAP is unchanged
    ]);
    expect(seen[2].windowEnd).toBe(T0 + 1000);
  });

  it('emits as trades leave the window, even with no new tick', () => {
    const sub = subscribe();
    ticks.next(tick('uniswap-v2', 1, 1000));
    jest.advanceTimersByTime(10_000);
    ticks.next(tick('uniswap-v3', 1, 3000));

    jest.advanceTimersByTime(WINDOW_MS - 10_000 - 1);
    expect(seen).toHaveLength(3); // nothing expired yet
    jest.advanceTimersByTime(1); // the first trade leaves
    jest.advanceTimersByTime(10_000); // and the second
    sub.unsubscribe();

    expect(seen.slice(3).map((v) => [v.trigger, v.price, v.trades])).toEqual([
      ['expiry', price(3000), 1],
      ['expiry', null, 0],
    ]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('marks the window complete once the stream has run for a whole window', () => {
    const sub = subscribe();
    jest.advanceTimersByTime(WINDOW_MS - 1);
    ticks.next(tick('uniswap-v2', 1, 2000));
    jest.advanceTimersByTime(1);
    ticks.next(tick('uniswap-v2', 1, 2000));
    sub.unsubscribe();

    expect(seen.map((v) => v.windowComplete)).toEqual([false, false, true]);
  });

  it('gives each subscription its own window, and clears its timer on unsubscribe', () => {
    const first = subscribe();
    ticks.next(tick('uniswap-v2', 1, 2000));
    first.unsubscribe();
    expect(jest.getTimerCount()).toBe(0);

    const second = subscribe();
    expect(seen[seen.length - 1]).toMatchObject({
      trigger: 'start',
      trades: 0,
    });
    second.unsubscribe();
  });
  it('passes on the source ending or failing, and leaves no timer behind', () => {
    const done = jest.fn();
    const failed = jest.fn();
    ticks.pipe(rollingVwap(WINDOW_MS)).subscribe({ complete: done });
    ticks.next(tick('uniswap-v2', 1, 2000));
    ticks.complete();
    expect(done).toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);

    const failing = new Subject<VolumeTick>();
    failing.pipe(rollingVwap(WINDOW_MS)).subscribe({ error: failed });
    failing.next(tick('uniswap-v2', 1, 2000));
    failing.error(new Error('boom'));
    expect(failed).toHaveBeenCalledWith(new Error('boom'));
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('toRollingVwapDto', () => {
  it('serializes the bigints as exact decimal strings, and the times as ISO-8601', () => {
    const w = new RollingVwapWindow(WINDOW_MS);
    const t = tick('uniswap-v3', 3, 2100);
    w.add(t, 0);
    const dto = toRollingVwapDto({
      pair: 'ETH/USDC',
      ...w.volume(),
      windowMs: WINDOW_MS,
      windowStart: Date.parse('2026-12-01T00:00:00.000Z'),
      windowEnd: Date.parse('2026-12-01T00:01:00.000Z'),
      windowComplete: true,
      trigger: 'tick',
      tick: t,
    });

    expect(JSON.parse(JSON.stringify(dto))).toEqual({
      pair: 'ETH/USDC',
      price: '2100.000000',
      baseVolume: '3.000000000000000000',
      quoteVolume: '6300.000000',
      trades: 1,
      sources: {
        coinbase: {
          price: null,
          baseVolume: fromRaw(0n, ETH),
          quoteVolume: fromRaw(0n, USDC),
          trades: 0,
        },
        'uniswap-v2': expect.objectContaining({ trades: 0 }) as object,
        'uniswap-v3': {
          price: '2100.000000',
          baseVolume: '3.000000000000000000',
          quoteVolume: '6300.000000',
          trades: 1,
        },
        'uniswap-v4': expect.objectContaining({ price: null }) as object,
      },
      windowSeconds: 60,
      windowStart: '2026-12-01T00:00:00.000Z',
      windowEnd: '2026-12-01T00:01:00.000Z',
      windowComplete: true,
      trigger: 'tick',
      tick: t,
    });
  });
});

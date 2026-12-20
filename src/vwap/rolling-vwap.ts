import { Observable, OperatorFunction } from 'rxjs';

import {
  ETH_USDC_PAIR,
  PRICE_SOURCES,
  PriceSource,
} from '../common/dto/price-update';
import { RollingVwapDto, SourceVwapDto } from './dto/rolling-vwap';
import { VolumeTick } from './dto/volume-tick';
import { ETH, fromRaw, toRaw, USDC, vwapPrice } from './volume-math';

/** The volume in a window, and its VWAP. Amounts are raw: wei and 10⁻⁶ USDC. */
export interface WindowVolume {
  /** Σ ETH traded, in wei: the weight */
  baseVolume: bigint;
  /** Σ USDC traded, in 10⁻⁶ USDC: Σ price × weight */
  quoteVolume: bigint;
  /** Ticks with volume in the window */
  trades: number;
  /** `quoteVolume / baseVolume`: raw USDC per 1 ETH (6 decimals), rounded down. `null` when nothing traded */
  price: bigint | null;
}

/** What made the rolling VWAP emit. */
export type VwapTrigger = 'start' | 'tick' | 'expiry';

/**
 * The rolling VWAP of ETH/USDC across every source: the composite price of
 * the trades in the last `windowMs`, weighted by the ETH they traded, with
 * the trade tick it is appended to.
 */
export interface RollingVwap extends WindowVolume {
  pair: typeof ETH_USDC_PAIR;
  /** Each source's part of the window, and its own VWAP */
  sources: Record<PriceSource, WindowVolume>;
  windowMs: number;
  /** Epoch ms: trades seen after `windowStart` and up to `windowEnd` are in */
  windowStart: number;
  windowEnd: number;
  /** `false` until the stream has run for a whole window: earlier, it holds less than `windowMs` of trades */
  windowComplete: boolean;
  /** `start`: on subscribe; `tick`: a volume tick arrived (`tick`); `expiry`: trades left the window */
  trigger: VwapTrigger;
  /** The volume tick this VWAP includes and is appended to; `null` for `start` and `expiry` */
  tick: VolumeTick | null;
}

interface Entry {
  /** Epoch ms the trade was seen */
  at: number;
  source: PriceSource;
  base: bigint;
  quote: bigint;
}

interface Sums {
  base: bigint;
  quote: bigint;
  trades: number;
}

const emptySums = (): Sums => ({ base: 0n, quote: 0n, trades: 0 });
const volumeOf = ({ base, quote, trades }: Sums): WindowVolume => ({
  baseVolume: base,
  quoteVolume: quote,
  trades,
  price: vwapPrice(base, quote),
});

/**
 * The trades of the last `windowMs`, with running sums overall and per
 * source: adding and evicting a trade are O(1). A trade seen at `at` is in
 * the window until `at + windowMs` (excluded). Zero-volume ticks (liquidity
 * events) weigh nothing and are not kept. Times are passed in, so the
 * window is a pure function of its inputs.
 */
export class RollingVwapWindow {
  private readonly entries: Entry[] = [];
  private head = 0;
  private readonly total = emptySums();
  private readonly bySource = Object.fromEntries(
    PRICE_SOURCES.map((s) => [s, emptySums()]),
  ) as Record<PriceSource, Sums>;

  constructor(readonly windowMs: number) {
    if (!Number.isInteger(windowMs) || windowMs <= 0) {
      throw new Error(`windowMs must be a positive integer; got ${windowMs}`);
    }
  }

  /** Adds `tick`'s volume, seen at `now`, after evicting what expired by then. */
  add(tick: VolumeTick, now: number): void {
    this.evict(now);
    const base = toRaw(tick.baseVolume, ETH.decimals);
    const quote = toRaw(tick.quoteVolume, USDC.decimals);
    if (base === 0n && quote === 0n) return;
    this.entries.push({ at: now, source: tick.source, base, quote });
    this.apply(tick.source, base, quote, 1);
  }

  /** Drops the trades seen at or before `now - windowMs`. */
  evict(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.head < this.entries.length) {
      const entry = this.entries[this.head];
      if (entry.at > cutoff) break;
      this.apply(entry.source, entry.base, entry.quote, -1);
      this.head++;
    }
    // Compact once the dropped prefix is most of the array.
    if (this.head > 1024 && this.head * 2 > this.entries.length) {
      this.entries.splice(0, this.head);
      this.head = 0;
    }
  }

  /** Epoch ms at which the oldest trade leaves the window; `undefined` when empty. */
  nextExpiry(): number | undefined {
    const oldest = this.entries[this.head];
    return oldest && oldest.at + this.windowMs;
  }

  /** The window's volume and VWAP, overall and per source. */
  volume(): WindowVolume & { sources: Record<PriceSource, WindowVolume> } {
    return {
      ...volumeOf(this.total),
      sources: Object.fromEntries(
        PRICE_SOURCES.map((s) => [s, volumeOf(this.bySource[s])]),
      ) as Record<PriceSource, WindowVolume>,
    };
  }

  private apply(
    source: PriceSource,
    base: bigint,
    quote: bigint,
    sign: 1 | -1,
  ): void {
    for (const sums of [this.total, this.bySource[source]]) {
      sums.base += BigInt(sign) * base;
      sums.quote += BigInt(sign) * quote;
      sums.trades += sign;
    }
  }
}

/**
 * Turns volume ticks (from any sources) into the rolling VWAP over the last
 * `windowMs`. It emits:
 *
 * - `start`, on subscribe: the empty window, so a consumer has a value;
 * - `tick`, for every volume tick, after adding it: the VWAP appended to
 *   that tick (a zero-volume tick leaves the VWAP as it was);
 * - `expiry`, when the oldest trade leaves the window with no tick to
 *   trigger an update: the window is time-bounded even when trading pauses.
 *
 * `clock` gives epoch ms (`Date.now` by default); each subscription has its
 * own window, which starts empty.
 */
export function rollingVwap(
  windowMs: number,
  clock: () => number = Date.now,
): OperatorFunction<VolumeTick, RollingVwap> {
  return (ticks) =>
    new Observable<RollingVwap>((subscriber) => {
      const window = new RollingVwapWindow(windowMs);
      const startedAt = clock();
      let timer: ReturnType<typeof setTimeout> | undefined;

      const emit = (trigger: VwapTrigger, tick: VolumeTick | null) => {
        const now = clock();
        subscriber.next({
          pair: ETH_USDC_PAIR,
          ...window.volume(),
          windowMs,
          windowStart: now - windowMs,
          windowEnd: now,
          windowComplete: now - startedAt >= windowMs,
          trigger,
          tick,
        });
      };
      const scheduleExpiry = () => {
        clearTimeout(timer);
        const expiry = window.nextExpiry();
        if (expiry === undefined) return;
        timer = setTimeout(
          () => {
            window.evict(clock());
            emit('expiry', null);
            scheduleExpiry();
          },
          Math.max(0, expiry - clock()),
        );
      };

      emit('start', null);
      const subscription = ticks.subscribe({
        next: (tick) => {
          window.add(tick, clock());
          emit('tick', tick);
          scheduleExpiry();
        },
        error: (err) => subscriber.error(err),
        complete: () => subscriber.complete(),
      });
      return () => {
        clearTimeout(timer);
        subscription.unsubscribe();
      };
    });
}

const sourceDto = (v: WindowVolume): SourceVwapDto => ({
  price: v.price === null ? null : fromRaw(v.price, USDC),
  baseVolume: fromRaw(v.baseVolume, ETH),
  quoteVolume: fromRaw(v.quoteVolume, USDC),
  trades: v.trades,
});

/** A `RollingVwap` as JSON: bigints as exact decimal strings, times as ISO-8601. */
export function toRollingVwapDto(vwap: RollingVwap): RollingVwapDto {
  return {
    pair: vwap.pair,
    ...sourceDto(vwap),
    sources: Object.fromEntries(
      PRICE_SOURCES.map((s) => [s, sourceDto(vwap.sources[s])]),
    ) as Record<PriceSource, SourceVwapDto>,
    windowSeconds: vwap.windowMs / 1000,
    windowStart: new Date(vwap.windowStart).toISOString(),
    windowEnd: new Date(vwap.windowEnd).toISOString(),
    windowComplete: vwap.windowComplete,
    trigger: vwap.trigger,
    tick: vwap.tick,
  };
}

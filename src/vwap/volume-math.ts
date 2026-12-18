import { TradeCandle } from '../coinbase/dto/trade-candle';
import { orient, PairSpec } from '../ethers/ethers.service';
import { formatFraction, formatPrice, Token } from '../ethers/execution-quotes';
import { V2SwapAmounts } from '../etherssdk/ethers.sdk.service';
import { VolumeTick } from './dto/volume-tick';

export const ETH: Token = { symbol: 'ETH', decimals: 18 };
export const USDC: Token = { symbol: 'USDC', decimals: 6 };

/** Raw volume of one tick: ETH in wei, USDC in 10⁻⁶ USDC. */
export interface RawVolume {
  base: bigint;
  quote: bigint;
}

/** The symbols of a pair's priced (base) and quote tokens. */
export function sidesOf(spec: PairSpec): { base: string; quote: string } {
  const { base, quote } = orient(0n, 0n, spec);
  return { base: base.symbol, quote: quote.symbol };
}

const abs = (n: bigint) => (n < 0n ? -n : n);

/**
 * A V3 or V4 swap's volume: the absolute balance delta of each token, put on
 * the base (ETH) and quote (USDC) side by the pool's token order. USDC is
 * `amount0` in the V3 USDC/WETH pool but `amount1` in the V4 ETH/USDC pool.
 * The input side includes the swap fee, as a trade's notional does.
 */
export function swapVolume(
  amount0: bigint,
  amount1: bigint,
  spec: PairSpec,
): RawVolume {
  const { base, quote } = orient(abs(amount0), abs(amount1), spec);
  return { base: base.reserve, quote: quote.reserve };
}

/**
 * A V2 swap's volume: what went in plus what came out of each token, as the
 * Uniswap V2 subgraph counts it (a normal swap has only one of the two).
 */
export function v2SwapVolume(swap: V2SwapAmounts, spec: PairSpec): RawVolume {
  return swapVolume(
    swap.amount0In + swap.amount0Out,
    swap.amount1In + swap.amount1Out,
    spec,
  );
}

/** A decimal string in raw units of `decimals`, digits past them dropped. */
export function toRaw(decimal: string, decimals: number): bigint {
  const [whole, fraction = ''] = decimal.trim().split('.');
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(fraction)) {
    throw new Error(`Not a non-negative decimal: "${decimal}"`);
  }
  return BigInt(whole + fraction.slice(0, decimals).padEnd(decimals, '0'));
}

/** A raw amount as a decimal string with all of the token's digits. */
export const fromRaw = (raw: bigint, token: Token): string =>
  formatFraction(raw, 10n ** BigInt(token.decimals), token.decimals);

/** Coinbase volume traded in one candle since the previous poll. */
export interface CandleVolume extends RawVolume {
  candle: TradeCandle;
  /** The candle's close (raw USDC per ETH), which `quote` was estimated at */
  close: bigint;
}

/**
 * Turns polls of Coinbase candles, whose `volume` is the bucket's total so
 * far, into the volume traded between polls.
 *
 * The first poll is a baseline: volume traded before the stream started is
 * not counted, as for the on-chain sources. After it, each candle yields its
 * growth since it was last seen (a new bucket: its whole volume), priced at
 * its close: the last trade, seconds old at a 5 s poll, so `quote` is an
 * estimate. Revisions down are ignored, so nothing is counted twice.
 */
export class CandleVolumeTracker {
  /** ETH volume (wei) last seen per bucket start. */
  private readonly seen = new Map<string, bigint>();
  private baselined = false;

  /** `candles` oldest first, as `_getEthUsdcTradeCandles` returns them. */
  update(candles: TradeCandle[]): CandleVolume[] {
    const traded: CandleVolume[] = [];
    for (const candle of candles) {
      const volume = toRaw(candle.volume, ETH.decimals);
      const previous = this.seen.get(candle.start);
      if (previous !== undefined && volume <= previous) continue;
      this.seen.set(candle.start, volume);
      if (!this.baselined) continue;
      const base = volume - (previous ?? 0n);
      const close = toRaw(candle.close, USDC.decimals);
      const quote = (base * close) / 10n ** BigInt(ETH.decimals);
      traded.push({ candle, base, quote, close });
    }
    this.baselined = true;
    // Forget buckets older than the window; keep any missing from this
    // response but inside it, so a bucket that reappears isn't recounted.
    const oldest = candles[0]?.start;
    if (oldest) {
      for (const start of this.seen.keys()) {
        if (start < oldest) this.seen.delete(start);
      }
    }
    return traded;
  }
}

/**
 * The fields of a `VolumeTick` that are computed from its raw volume. The
 * price is `quote / base`, unless the quote was estimated at a known `price`
 * (raw USDC per ETH), which is then reported as is.
 */
export function volumeFields(
  { base, quote }: RawVolume,
  price?: bigint,
): Pick<VolumeTick, 'baseVolume' | 'quoteVolume' | 'price'> {
  let formatted: string | null = null;
  if (base !== 0n)
    formatted =
      price === undefined
        ? formatPrice(quote, USDC, base, ETH)
        : fromRaw(price, USDC);
  return {
    baseVolume: fromRaw(base, ETH),
    quoteVolume: fromRaw(quote, USDC),
    price: formatted,
  };
}

/**
 * The volume-weighted average price of a total volume, as a bigint: raw USDC
 * (10⁻⁶ USDC) per 1 ETH, rounded down. `Σ quote / Σ base` is every trade's
 * price weighted by the ETH it traded. `null` when nothing traded.
 */
export function vwapPrice(base: bigint, quote: bigint): bigint | null {
  return base === 0n ? null : (quote * 10n ** BigInt(ETH.decimals)) / base;
}

/**
 * The volume-weighted average price of `ticks`, in USDC per ETH rounded down
 * to 6 decimals (see `vwapPrice`). Zero-volume ticks weigh nothing. `null`
 * when nothing traded.
 */
export function vwap(
  ticks: Iterable<Pick<VolumeTick, 'baseVolume' | 'quoteVolume'>>,
): string | null {
  let base = 0n;
  let quote = 0n;
  for (const tick of ticks) {
    base += toRaw(tick.baseVolume, ETH.decimals);
    quote += toRaw(tick.quoteVolume, USDC.decimals);
  }
  const price = vwapPrice(base, quote);
  return price === null ? null : fromRaw(price, USDC);
}

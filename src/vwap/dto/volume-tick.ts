import { ETH_USDC_PAIR, PriceSource } from '../../common/dto/price-update';

/**
 * What a volume tick records: a trade (`Swap`), the volume a Coinbase
 * candle grew by since the last poll (`Candle`), or a pool event that
 * trades nothing (liquidity or fee changes, volume 0).
 */
export type VolumeEvent =
  | 'Swap'
  | 'Candle'
  | 'Mint'
  | 'Burn'
  | 'ModifyLiquidity'
  | 'ProtocolFeeUpdated';

/**
 * ETH/USDC volume traded on one source since its previous tick: the weight
 * for a volume-weighted average price. Over any set of ticks,
 * `VWAP = Σ quoteVolume / Σ baseVolume` (see `vwap()`): each trade's price
 * weighted by the ETH it traded.
 *
 * Volumes are decimal strings with the token's full precision (18 digits
 * for ETH, 6 for USDC), so they convert back to raw units exactly.
 */
export class VolumeTick {
  source: PriceSource;
  pair: typeof ETH_USDC_PAIR;
  event: VolumeEvent;
  /** ETH traded: the VWAP weight. `"0.000000000000000000"` when nothing traded */
  baseVolume: string;
  /**
   * USDC traded: price × weight. Exact for Uniswap (from the log); for
   * Coinbase, estimated as the ETH volume × the candle's close (`estimated`)
   */
  quoteVolume: string;
  /** `quoteVolume / baseVolume`: the average price traded at, USDC per ETH. `null` when nothing traded */
  price: string | null;
  /** `true` when `quoteVolume` is estimated rather than read from a trade */
  estimated: boolean;
  /** Block of the event. `null` for Coinbase */
  blockNumber: number | null;
  /** Transaction of the event. `null` for Coinbase */
  transactionHash: string | null;
  /** Position of the log in its block. `null` for Coinbase */
  logIndex: number | null;
  /** Coinbase: ISO-8601 start of the one-minute candle the volume traded in. `null` for Uniswap */
  candleStart: string | null;
  /** ISO-8601 time the app saw the volume */
  timestamp: string;
}

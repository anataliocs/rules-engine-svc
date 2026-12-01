import { ExecutionQuote, GasEstimate } from './execution-quote';

/** A tick range and the prices at its two ends, in `quoteToken` per `baseToken`. */
export class TickRange {
  tickLower: number;
  tickUpper: number;
  /**
   * Lower end of the price range. For USDC/WETH (token0 USDC, ETH priced in
   * USDC) the price falls as the tick rises, so this is the price at `tickUpper`.
   */
  priceLow: string;
  /** Upper end of the price range (the price at `tickLower` for USDC/WETH) */
  priceHigh: string;
}

/** Uniswap V3 pool state at one on-chain position. */
export class V3SpotPrice {
  /** Uniswap V3 pool contract address */
  pool: string;
  /** e.g. `WETH` */
  baseToken: string;
  /** e.g. `USDC` */
  quoteToken: string;
  /** Fee tier in hundredths of a bip: 500 = 0.05% */
  feePips: number;
  tickSpacing: number;
  /**
   * Exact mid-market price of 1 `baseToken` in `quoteToken`, from
   * `sqrtPriceX96` (before the fee). A decimal string with
   * `SPOT_PRICE_DECIMALS` digits, rounded down.
   */
  price: string;
  /** `sqrt(token1/token0) · 2^96` (raw units) as a decimal string */
  sqrtPriceX96: string;
  /** Current tick: `1.0001^tick ≤ token1/token0 < 1.0001^(tick+1)` */
  tick: number;
  /** In-range liquidity `L` as a decimal string */
  liquidity: string;
  /** The tick-spacing bucket the price is in: `[⌊tick/spacing⌋·spacing, +spacing)` */
  tickRange: TickRange;
  /**
   * Between the nearest initialized ticks around the price: the range in
   * which `liquidity` is constant and the curve is one `x·y = L²` segment.
   * `null` if no initialized tick is within one bitmap word on either side.
   */
  liquidityRange: TickRange | null;
  /**
   * `slot0`: read when the stream starts. `Swap`: from the log.
   * `Mint` / `Burn`: `slot0` re-read after liquidity changed in that block.
   */
  source: 'slot0' | 'Swap' | 'Mint' | 'Burn';
  /** Block the state is from */
  blockNumber: number;
  /** Transaction of the `Swap`, `Mint` or `Burn`. `null` for the start-up read. */
  transactionHash: string | null;
  /** Position of the `Swap` log in its block. `null` for a `slot0` read. */
  logIndex: number | null;
  /** ISO-8601 time the app read the state */
  timestamp: string;
}

/** The V3 spot price event plus execution quotes for each ticket size. */
export class V3SpotPriceWithQuotes extends V3SpotPrice {
  /** The pool's LP fee in bps (5 = 0.05%) */
  lpFeeBps: number;
  /** Estimated gas for one swap that crosses no initialized tick */
  gas: GasEstimate;
  /**
   * A `buy` and a `sell` quote per ticket size (`TICKET_SIZES`), smallest
   * first, simulated tick by tick like `UniswapV3Pool.swap`
   */
  quotes: ExecutionQuote[];
}

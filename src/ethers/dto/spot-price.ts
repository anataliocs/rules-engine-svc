export class SpotPrice {
  /** Uniswap V2 pair contract address */
  pair: string;
  /** e.g. `WETH` */
  baseToken: string;
  /** e.g. `USDC` */
  quoteToken: string;
  /**
   * Spot (mid-market) price of 1 `baseToken` in `quoteToken`: the reserve
   * ratio, before the pool's 0.3% fee. A decimal string with
   * `SPOT_PRICE_DECIMALS` digits, rounded down.
   */
  price: string;
  /** Raw `reserve0` (token0's smallest unit) as a decimal string */
  reserve0: string;
  /** Raw `reserve1` (token1's smallest unit) as a decimal string */
  reserve1: string;
  /** `getReserves`: snapshot read when the stream starts. `Sync`: on-chain event. */
  source: 'getReserves' | 'Sync';
  /** Block the reserves are from */
  blockNumber: number;
  /** Transaction that emitted the `Sync` log. `null` for a snapshot. */
  transactionHash: string | null;
  /** Position of the `Sync` log in its block. `null` for a snapshot. */
  logIndex: number | null;
  /** ISO-8601 time the app read the reserves */
  timestamp: string;
}

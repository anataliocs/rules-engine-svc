/** The pair every price feed prices: 1 ETH in USDC. */
export const ETH_USDC_PAIR = 'ETH/USDC';

/** The upstreams that price ETH/USDC. */
export const PRICE_SOURCES = [
  'coinbase',
  'uniswap-v2',
  'uniswap-v3',
  'uniswap-v4',
] as const;

/** The upstream a `PriceUpdate` came from. */
export type PriceSource = (typeof PRICE_SOURCES)[number];

/**
 * One ETH/USDC price from one source: the shape every price feed emits, so
 * feeds can be merged into one stream and told apart by `source`.
 *
 * The top-level fields mean the same thing for every source. `detail` is the
 * source's own DTO (its quotes, reserves, ticks...), typed by `Source`.
 */
export class PriceUpdate<
  Source extends PriceSource = PriceSource,
  Detail = unknown,
> {
  source: Source;
  /** Always `ETH/USDC`. A feed that reads any other pair is refused */
  pair: typeof ETH_USDC_PAIR;
  /** `ETH`. WETH (Uniswap V2/V3) is 1:1 redeemable for ETH, so it is reported as `ETH` */
  baseToken: 'ETH';
  quoteToken: 'USDC';
  /**
   * USDC per 1 ETH, as a decimal string. Coinbase: the last trade price.
   * Uniswap: the pool's mid price, before fees.
   */
  price: string;
  /** ISO-8601 time the app read the price */
  timestamp: string;
  /** Block the price is from. `null` for off-chain sources (Coinbase) */
  blockNumber: number | null;
  /** The source's own DTO, with everything it knows about this price */
  detail: Detail;
}

import { ETH_USDC_PAIR, PriceSource, PriceUpdate } from './dto/price-update';

/** Symbols accepted as the base token: WETH is 1:1 redeemable for ETH. */
const ETH_SYMBOLS: readonly string[] = ['ETH', 'WETH'];

/** The fields a source reports, before they are put in a `PriceUpdate`. */
export interface SourcePrice {
  /** The source's symbol for the priced token, e.g. `ETH` or `WETH` */
  baseToken: string;
  /** The source's symbol for the quote token, e.g. `USDC` */
  quoteToken: string;
  price: string;
  timestamp: string;
  blockNumber: number | null;
}

/**
 * Throws unless `baseToken`/`quoteToken` is ETH (or WETH) / USDC, so no
 * other pair reaches a price or volume stream.
 */
export function assertEthUsdc(
  source: PriceSource,
  baseToken: string,
  quoteToken: string,
): void {
  if (!ETH_SYMBOLS.includes(baseToken) || quoteToken !== 'USDC') {
    throw new Error(
      `${source} priced ${baseToken}/${quoteToken}, expected ${ETH_USDC_PAIR}`,
    );
  }
}

/**
 * Wraps a source's DTO as an ETH/USDC `PriceUpdate`. Throws when the source
 * priced another pair (see `assertEthUsdc`).
 */
export function toEthUsdcPriceUpdate<Source extends PriceSource, Detail>(
  source: Source,
  detail: Detail,
  { baseToken, quoteToken, price, timestamp, blockNumber }: SourcePrice,
): PriceUpdate<Source, Detail> {
  assertEthUsdc(source, baseToken, quoteToken);
  return {
    source,
    pair: ETH_USDC_PAIR,
    baseToken: 'ETH',
    quoteToken: 'USDC',
    price,
    timestamp,
    blockNumber,
    detail,
  };
}

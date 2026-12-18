import { PriceUpdate } from '../../common/dto/price-update';
import { SpotPriceWithQuotes } from './execution-quote';
import { V3SpotPriceWithQuotes } from './v3-spot-price';
import { V4SpotPriceWithQuotes } from './v4-spot-price';

/** The Uniswap V2 USDC/WETH pair's price: `detail` has its reserves and quotes. */
export type UniswapV2PriceUpdate = PriceUpdate<
  'uniswap-v2',
  SpotPriceWithQuotes
>;

/** The Uniswap V3 USDC/WETH pool's price: `detail` has its ticks and quotes. */
export type UniswapV3PriceUpdate = PriceUpdate<
  'uniswap-v3',
  V3SpotPriceWithQuotes
>;

/** The Uniswap V4 ETH/USDC pool's price: `detail` has its fees, ticks and quotes. */
export type UniswapV4PriceUpdate = PriceUpdate<
  'uniswap-v4',
  V4SpotPriceWithQuotes
>;

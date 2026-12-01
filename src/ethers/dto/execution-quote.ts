import { SpotPrice } from './spot-price';

/** Estimated network cost of one swap. */
export class GasEstimate {
  /** `eth_gasPrice` when the update was processed, in wei, as a decimal string */
  gasPriceWei: string;
  /** Assumed gas used by one Uniswap V2 router swap (`SWAP_GAS_UNITS`) */
  gasUnits: number;
  /** `gasPriceWei · gasUnits`, in wei, as a decimal string */
  costWei: string;
  /** The gas cost in the quote token at the pool's mid price, e.g. `"0.412345"` USDC */
  cost: string;
}

/**
 * What a swap of one ticket size would execute at against the current
 * reserves. Amounts and prices are decimal strings in whole tokens, rounded
 * toward zero; prices are `quoteToken` per `baseToken`.
 */
export class ExecutionQuote {
  /** `buy`: pay the quote token for the base token. `sell`: the reverse. */
  side: 'buy' | 'sell';
  /** Ticket size in whole quote tokens (USDC ≈ USD), e.g. `"100"` */
  notional: string;
  tokenIn: string;
  /** Input amount. For a sell, the base amount worth `notional` at mid. */
  amountIn: string;
  tokenOut: string;
  /** Output of the constant product `getAmountOut`, after the 0.3% LP fee */
  amountOut: string;
  /** Average fill price `Δquote / Δbase`: LP fee and price impact included, gas excluded */
  executionPrice: string;
  /** `executionPrice − spot`, in quote tokens per base token (buys above, sells below) */
  spotDelta: string;
  /** LP fee paid, in the quote token */
  lpFee: string;
  /**
   * Uniswap V4 only: the protocol's part of the swap fee, in the quote
   * token, on top of `lpFee` (`"0.000000"` while the protocol fee is off)
   */
  protocolFee?: string;
  /** Price impact alone: the net-of-fee input vs spot, in bps (positive = worse than mid) */
  priceImpactBps: string;
  /** `executionPrice` vs spot, in bps: LP fee plus price impact (positive = worse than mid) */
  slippageBps: string;
  /** Effective price after paying the estimated gas in the quote token */
  allInPrice: string;
  /** `allInPrice` vs spot, in bps (positive = worse than mid) */
  allInSlippageBps: string;
  /**
   * What leaves your wallet for a buy (input plus gas), or what you net from
   * a sell (output minus gas), in the quote token
   */
  allInAmount: string;
  /** Uniswap V3 and V4 only: initialized ticks the swap crosses */
  ticksCrossed?: number;
}

/** The spot price event plus execution quotes for each ticket size. */
export class SpotPriceWithQuotes extends SpotPrice {
  /** Uniswap V2 LP fee in bps (30 = 0.3%) */
  lpFeeBps: number;
  /** Estimated gas for one swap */
  gas: GasEstimate;
  /** A `buy` and a `sell` quote per ticket size (`TICKET_SIZES`), smallest first */
  quotes: ExecutionQuote[];
}

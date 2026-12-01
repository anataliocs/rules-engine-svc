import { ExecutionQuote, GasEstimate } from './dto/execution-quote';

/** Uniswap V2 LP fee: 0.3% of the input amount stays in the pool. */
export const LP_FEE_BPS = 30n;
const BPS = 10_000n;

/**
 * Ticket sizes quoted on every update, in whole quote-token units (USDC ≈ USD).
 */
export const TICKET_SIZES = [10, 100, 200, 500, 1000] as const;

/**
 * Estimated gas for a single-hop router swap that crosses no initialized
 * tick (V2 `swapExactTokensForETH` / `swapExactETHForTokens`, V3
 * `exactInputSingle`: typically ~110k–130k). Used to price gas in USDC.
 */
export const SWAP_GAS_UNITS = 130_000n;

/** Fractional digits of prices and quote-token amounts: USDC's precision. */
export const QUOTE_DECIMALS = 6;
/** Fractional digits of basis points. */
const BPS_DECIMALS = 2;

export interface Token {
  symbol: string;
  decimals: number;
}

/** One side of the pool: a token and its raw reserve. */
export interface Side extends Token {
  reserve: bigint;
}

/**
 * The mid (spot) price as an exact fraction: `quote` raw quote-token units
 * per `base` raw base-token units. V2: the reserves. V3: from `sqrtPriceX96`.
 */
export interface Mid {
  quote: bigint;
  base: bigint;
}

/** Raw result of swapping an exact input. */
export interface SwapResult {
  amountIn: bigint;
  amountOut: bigint;
  /** The whole swap fee charged, in the input token */
  feeAmount: bigint;
  /** V4 only: the protocol's part of `feeAmount` (the rest is the LP fee) */
  protocolFeeAmount?: bigint;
  /** V3 and V4 only: initialized ticks the swap crossed */
  ticksCrossed?: number;
}

/** Swaps an exact `amountIn`: quote token in for a `buy`, base token in for a `sell`. */
export type ExactInputSwap = (
  side: 'buy' | 'sell',
  amountIn: bigint,
) => SwapResult;

export interface ExecutionQuotes {
  lpFeeBps: number;
  gas: GasEstimate;
  quotes: ExecutionQuote[];
}

/**
 * `num / den` as a decimal string with `decimals` fractional digits,
 * truncated toward zero. Exact bigint math: no float rounding.
 */
export function formatFraction(
  num: bigint,
  den: bigint,
  decimals: number,
): string {
  if (den === 0n) throw new Error('Division by zero');
  const negative = num < 0n !== den < 0n && num !== 0n;
  const abs = (v: bigint) => (v < 0n ? -v : v);
  const scaled = (abs(num) * 10n ** BigInt(decimals)) / abs(den);
  const unit = 10n ** BigInt(decimals);
  const whole = scaled / unit;
  const fraction = (scaled % unit).toString().padStart(decimals, '0');
  const sign = negative && scaled !== 0n ? '-' : '';
  return decimals === 0 ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
}

/** A raw token amount as a decimal string in whole tokens. */
const formatUnits = (raw: bigint, token: Token) =>
  formatFraction(raw, 10n ** BigInt(token.decimals), token.decimals);

/**
 * Price of `baseAmount` in `quoteAmount` (both raw) in whole quote tokens per
 * whole base token, rounded toward zero.
 */
export function formatPrice(
  quoteAmount: bigint,
  quote: Token,
  baseAmount: bigint,
  base: Token,
  decimals: number = QUOTE_DECIMALS,
): string {
  return formatFraction(
    quoteAmount * 10n ** BigInt(base.decimals),
    baseAmount * 10n ** BigInt(quote.decimals),
    decimals,
  );
}

/**
 * Uniswap V2 `getAmountOut`: the constant product `x · y = k` applied to the
 * input after the 0.3% LP fee, rounded down like the router.
 * `out = in·997·rOut / (rIn·1000 + in·997)`
 * @see https://github.com/Uniswap/v2-periphery/blob/master/contracts/libraries/UniswapV2Library.sol
 */
export function getAmountOut(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
): bigint {
  if (amountIn <= 0n) throw new Error('Insufficient input amount');
  if (reserveIn <= 0n || reserveOut <= 0n) {
    throw new Error('Insufficient liquidity');
  }
  const amountInWithFee = amountIn * (BPS - LP_FEE_BPS);
  return (amountInWithFee * reserveOut) / (reserveIn * BPS + amountInWithFee);
}

/**
 * Gas for one swap, priced in the quote token at the mid price.
 * Assumes the base token is WETH, so wei convert 1:1 to raw base units.
 */
export function estimateGas(
  gasPriceWei: bigint,
  mid: Mid,
  quote: Token,
  gasUnits: bigint = SWAP_GAS_UNITS,
): { gas: GasEstimate; costQuoteRaw: bigint } {
  const costWei = gasPriceWei * gasUnits;
  const costQuoteRaw = (costWei * mid.quote) / mid.base;
  return {
    costQuoteRaw,
    gas: {
      gasPriceWei: gasPriceWei.toString(),
      gasUnits: Number(gasUnits),
      costWei: costWei.toString(),
      cost: formatUnits(costQuoteRaw, quote),
    },
  };
}

/**
 * Builds one quote from a swap result, splitting how far it lands from spot
 * into its three causes: the LP fee, the price impact of moving along the
 * curve, and gas.
 *
 * - `spotDelta`: `executionPrice − spot`, in quote tokens per base token.
 * - `priceImpactBps`: the curve alone, i.e. the net-of-fee input vs spot.
 * - `slippageBps`: `executionPrice` vs spot (fee and price impact).
 * - `allInPrice` / `allInSlippageBps`: also paying `gasCostQuoteRaw`.
 * - `allInAmount`: what a buy costs in total (input plus gas), or what a
 *   sell nets (output minus gas), in the quote token.
 *
 * Basis points are positive when worse than spot.
 */
export function buildQuote(
  side: 'buy' | 'sell',
  notional: number,
  base: Token,
  quote: Token,
  mid: Mid,
  swap: SwapResult,
  gasCostQuoteRaw: bigint,
): ExecutionQuote {
  const { amountIn, amountOut, feeAmount } = swap;
  if (amountOut === 0n) {
    throw new Error(
      `$${notional} ${side} gets no ${side === 'buy' ? base.symbol : quote.symbol}`,
    );
  }
  const buy = side === 'buy';
  const sign = buy ? 1n : -1n;
  // The fill's quote-token and base-token amounts.
  const [quoteAmt, baseAmt] = buy
    ? [amountIn, amountOut]
    : [amountOut, amountIn];
  const bps = (q: bigint, b: bigint) =>
    formatFraction(
      sign * (q * mid.base - b * mid.quote) * BPS,
      b * mid.quote,
      BPS_DECIMALS,
    );
  const netIn = amountIn - feeAmount;
  const allIn = buy ? quoteAmt + gasCostQuoteRaw : quoteAmt - gasCostQuoteRaw;
  const scale = (t: Token) => 10n ** BigInt(t.decimals);
  // A sell pays its fees in the base token: shown at mid in the quote token.
  const inQuote = (fee: bigint) =>
    formatUnits(buy ? fee : (fee * mid.quote) / mid.base, quote);
  const protocolFee = swap.protocolFeeAmount;

  return {
    side,
    notional: notional.toString(),
    tokenIn: (buy ? quote : base).symbol,
    amountIn: formatUnits(amountIn, buy ? quote : base),
    tokenOut: (buy ? base : quote).symbol,
    amountOut: formatUnits(amountOut, buy ? base : quote),
    executionPrice: formatPrice(quoteAmt, quote, baseAmt, base),
    spotDelta: formatFraction(
      (quoteAmt * mid.base - mid.quote * baseAmt) * scale(base),
      baseAmt * mid.base * scale(quote),
      QUOTE_DECIMALS,
    ),
    lpFee: inQuote(feeAmount - (protocolFee ?? 0n)),
    ...(protocolFee === undefined ? {} : { protocolFee: inQuote(protocolFee) }),
    priceImpactBps: buy ? bps(netIn, amountOut) : bps(amountOut, netIn),
    slippageBps: bps(quoteAmt, baseAmt),
    allInPrice: formatPrice(allIn, quote, baseAmt, base),
    allInSlippageBps: bps(allIn, baseAmt),
    allInAmount: formatUnits(allIn, quote),
    ...(swap.ticksCrossed === undefined
      ? {}
      : { ticksCrossed: swap.ticksCrossed }),
  };
}

/**
 * Gas estimate plus a buy and a sell quote per ticket size, for any venue:
 * `swap` simulates the exact-input swap in memory.
 *
 * - `buy`: pay `notional` quote tokens, receive base tokens.
 * - `sell`: sell the base tokens worth `notional` at mid, receive quote tokens.
 */
export function buildExecutionQuotes(opts: {
  base: Token;
  quote: Token;
  mid: Mid;
  lpFeeBps: number;
  gasPriceWei: bigint;
  swap: ExactInputSwap;
  ticketSizes?: readonly number[];
}): ExecutionQuotes {
  const { base, quote, mid, swap } = opts;
  const { gas, costQuoteRaw } = estimateGas(opts.gasPriceWei, mid, quote);
  const quotes = (opts.ticketSizes ?? TICKET_SIZES).flatMap((notional) => {
    const quoteIn = BigInt(notional) * 10n ** BigInt(quote.decimals);
    const baseIn = (quoteIn * mid.base) / mid.quote;
    if (baseIn === 0n) throw new Error(`$${notional} is no ${base.symbol}`);
    const q = (side: 'buy' | 'sell', amountIn: bigint) =>
      buildQuote(
        side,
        notional,
        base,
        quote,
        mid,
        swap(side, amountIn),
        costQuoteRaw,
      );
    return [q('buy', quoteIn), q('sell', baseIn)];
  });
  return { lpFeeBps: opts.lpFeeBps, gas, quotes };
}

/**
 * Uniswap V2 quotes from the pair's reserves: `getAmountOut` with the 0.3%
 * LP fee. Pure, in-memory bigint math.
 */
export function executionQuotes(
  base: Side,
  quote: Side,
  gasPriceWei: bigint,
  ticketSizes: readonly number[] = TICKET_SIZES,
): ExecutionQuotes {
  return buildExecutionQuotes({
    base,
    quote,
    mid: { quote: quote.reserve, base: base.reserve },
    lpFeeBps: Number(LP_FEE_BPS),
    gasPriceWei,
    ticketSizes,
    swap: (side, amountIn) => {
      const [rIn, rOut] =
        side === 'buy'
          ? [quote.reserve, base.reserve]
          : [base.reserve, quote.reserve];
      return {
        amountIn,
        amountOut: getAmountOut(amountIn, rIn, rOut),
        feeAmount: (amountIn * LP_FEE_BPS) / BPS,
      };
    },
  });
}

import { ExecutionQuote, GasEstimate } from './dto/execution-quote';

/** Uniswap V2 LP fee: 0.3% of the input amount stays in the pool. */
export const LP_FEE_BPS = 30n;
const BPS = 10_000n;

/**
 * Ticket sizes quoted on every update, in whole quote-token units (USDC ≈ USD).
 */
export const TICKET_SIZES = [10, 100, 200, 500, 1000] as const;

/**
 * Estimated gas for a single-hop Uniswap V2 router swap (`swapExactTokensForETH`
 * / `swapExactETHForTokens` typically use ~110k–130k). Used to price gas in USDC.
 */
export const SWAP_GAS_UNITS = 130_000n;

/** Fractional digits of prices and quote-token amounts: USDC's precision. */
export const QUOTE_DECIMALS = 6;
/** Fractional digits of slippage in basis points. */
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
 * Gas for one swap, priced in the quote token at the pool's mid price.
 * Assumes the base token is WETH, so wei convert 1:1 to raw base units.
 */
export function estimateGas(
  gasPriceWei: bigint,
  base: Side,
  quote: Side,
  gasUnits: bigint = SWAP_GAS_UNITS,
): { gas: GasEstimate; costQuoteRaw: bigint } {
  const costWei = gasPriceWei * gasUnits;
  const costQuoteRaw = (costWei * quote.reserve) / base.reserve;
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
 * Buy and sell quotes for one ticket size of `notional` whole quote tokens.
 *
 * - `buy`: pay `notional` quote tokens, receive base tokens.
 * - `sell`: sell the base tokens worth `notional` at mid, receive quote tokens.
 *
 * `executionPrice` includes the LP fee and the price impact of the trade;
 * `allInPrice` also charges `gasCostQuoteRaw`. Slippage is measured against
 * the mid price, in basis points, positive when worse than mid.
 */
export function quoteTicket(
  notional: number,
  base: Side,
  quote: Side,
  gasCostQuoteRaw: bigint,
): ExecutionQuote[] {
  const quoteIn = BigInt(notional) * 10n ** BigInt(quote.decimals);
  // Slippage of a trade of `quoteAmount` for `baseAmount` vs mid
  // (quote.reserve / base.reserve), in bps; `sign` 1 for buys, -1 for sells.
  const slippageBps = (quoteAmount: bigint, baseAmount: bigint, sign: bigint) =>
    formatFraction(
      sign * (quoteAmount * base.reserve - baseAmount * quote.reserve) * BPS,
      baseAmount * quote.reserve,
      BPS_DECIMALS,
    );
  const fee = (amount: bigint) => (amount * LP_FEE_BPS) / BPS;

  // Buy base with quote.
  const baseOut = getAmountOut(quoteIn, quote.reserve, base.reserve);
  if (baseOut === 0n) throw new Error(`$${notional} buys no ${base.symbol}`);
  const buyAllIn = quoteIn + gasCostQuoteRaw;
  const buy: ExecutionQuote = {
    side: 'buy',
    notional: notional.toString(),
    tokenIn: quote.symbol,
    amountIn: formatUnits(quoteIn, quote),
    tokenOut: base.symbol,
    amountOut: formatUnits(baseOut, base),
    executionPrice: formatPrice(quoteIn, quote, baseOut, base),
    lpFee: formatUnits(fee(quoteIn), quote),
    slippageBps: slippageBps(quoteIn, baseOut, 1n),
    allInPrice: formatPrice(buyAllIn, quote, baseOut, base),
    allInSlippageBps: slippageBps(buyAllIn, baseOut, 1n),
  };

  // Sell the base amount worth `notional` at mid.
  const baseIn = (quoteIn * base.reserve) / quote.reserve;
  if (baseIn === 0n) throw new Error(`$${notional} is no ${base.symbol}`);
  const quoteOut = getAmountOut(baseIn, base.reserve, quote.reserve);
  const sellAllIn = quoteOut - gasCostQuoteRaw;
  const sell: ExecutionQuote = {
    side: 'sell',
    notional: notional.toString(),
    tokenIn: base.symbol,
    amountIn: formatUnits(baseIn, base),
    tokenOut: quote.symbol,
    amountOut: formatUnits(quoteOut, quote),
    executionPrice: formatPrice(quoteOut, quote, baseIn, base),
    // The fee is taken in the base token; shown at mid in the quote token.
    lpFee: formatUnits((fee(baseIn) * quote.reserve) / base.reserve, quote),
    slippageBps: slippageBps(quoteOut, baseIn, -1n),
    allInPrice: formatPrice(sellAllIn, quote, baseIn, base),
    allInSlippageBps: slippageBps(sellAllIn, baseIn, -1n),
  };

  return [buy, sell];
}

/**
 * Gas estimate plus buy and sell quotes for every ticket size, from the
 * pool's reserves and the current gas price. Pure, in-memory bigint math.
 */
export function executionQuotes(
  base: Side,
  quote: Side,
  gasPriceWei: bigint,
  ticketSizes: readonly number[] = TICKET_SIZES,
): { lpFeeBps: number; gas: GasEstimate; quotes: ExecutionQuote[] } {
  const { gas, costQuoteRaw } = estimateGas(gasPriceWei, base, quote);
  return {
    lpFeeBps: Number(LP_FEE_BPS),
    gas,
    quotes: ticketSizes.flatMap((n) =>
      quoteTicket(n, base, quote, costQuoteRaw),
    ),
  };
}

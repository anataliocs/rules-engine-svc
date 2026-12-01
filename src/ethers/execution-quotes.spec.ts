import {
  estimateGas,
  executionQuotes,
  formatFraction,
  getAmountOut,
  Side,
  TICKET_SIZES,
} from './execution-quotes';

const usdc = (n: number) => BigInt(n) * 10n ** 6n;
const weth = (n: number) => BigInt(n) * 10n ** 18n;
const GWEI = 10n ** 9n;

/** 2,000,000 USDC / 1,000 WETH: mid 2000 USDC per WETH. */
const base: Side = { symbol: 'WETH', decimals: 18, reserve: weth(1000) };
const quote: Side = { symbol: 'USDC', decimals: 6, reserve: usdc(2_000_000) };

describe('formatFraction', () => {
  it('truncates toward zero with a fixed number of digits', () => {
    expect(formatFraction(1n, 3n, 6)).toBe('0.333333');
    expect(formatFraction(-1n, 3n, 2)).toBe('-0.33');
    expect(formatFraction(7n, 2n, 0)).toBe('3');
    expect(formatFraction(-1n, 1000n, 2)).toBe('0.00'); // no "-0.00"
  });

  it('rejects a zero denominator', () => {
    expect(() => formatFraction(1n, 0n, 2)).toThrow('Division by zero');
  });
});

describe('getAmountOut', () => {
  it('matches the Uniswap V2 library: constant product after the 0.3% fee, rounded down', () => {
    // 1000 USDC into 2M USDC / 1000 WETH
    const out = getAmountOut(usdc(1000), quote.reserve, base.reserve);
    expect(out).toBe(498251621566649025n);
    // Independent float check of x·y = k with 99.7% of the input.
    const x = 2_000_000;
    const y = 1000;
    const dx = 1000 * 0.997;
    expect(Number(out) / 1e18).toBeCloseTo((y * dx) / (x + dx), 12);
  });

  it('keeps k from decreasing', () => {
    const amountIn = usdc(500);
    const out = getAmountOut(amountIn, quote.reserve, base.reserve);
    expect((quote.reserve + amountIn) * (base.reserve - out)).toBeGreaterThan(
      quote.reserve * base.reserve,
    );
  });

  it('rejects empty input or reserves', () => {
    expect(() => getAmountOut(0n, 1n, 1n)).toThrow('Insufficient input');
    expect(() => getAmountOut(1n, 0n, 1n)).toThrow('Insufficient liquidity');
  });
});

describe('estimateGas', () => {
  it('prices gasUnits × gasPrice in the quote token at mid', () => {
    const { gas, costQuoteRaw } = estimateGas(
      10n * GWEI,
      { quote: quote.reserve, base: base.reserve },
      quote,
    );
    // 130k × 10 gwei = 0.0013 ETH × 2000 = 2.60 USDC
    expect(gas).toEqual({
      gasPriceWei: '10000000000',
      gasUnits: 130_000,
      costWei: '1300000000000000',
      cost: '2.600000',
    });
    expect(costQuoteRaw).toBe(2_600_000n);
  });
});

describe('executionQuotes', () => {
  const { lpFeeBps, gas, quotes } = executionQuotes(base, quote, 10n * GWEI);
  const find = (side: 'buy' | 'sell', notional: number) =>
    quotes.find((q) => q.side === side && q.notional === `${notional}`)!;

  it('quotes a buy and a sell for each ticket size, smallest first', () => {
    expect(TICKET_SIZES).toEqual([10, 100, 200, 500, 1000]);
    expect(lpFeeBps).toBe(30);
    expect(gas.cost).toBe('2.600000');
    expect(quotes.map((q) => `${q.side}:${q.notional}`)).toEqual(
      TICKET_SIZES.flatMap((n) => [`buy:${n}`, `sell:${n}`]),
    );
  });

  it('buys: pays the notional in USDC, fills above mid by the fee plus price impact', () => {
    expect(find('buy', 1000)).toEqual({
      side: 'buy',
      notional: '1000',
      tokenIn: 'USDC',
      amountIn: '1000.000000',
      tokenOut: 'WETH',
      amountOut: '0.498251621566649025',
      executionPrice: '2007.018054',
      spotDelta: '7.018054',
      lpFee: '3.000000',
      // The curve alone: ~Δx / x = 1000 / 2M = 5 bps
      priceImpactBps: '4.98',
      // 30 bps fee + ~5 bps impact
      slippageBps: '35.09',
      // (1000 + 2.60 gas) / 0.49825… WETH
      allInPrice: '2012.236301',
      allInSlippageBps: '61.18',
      // What leaves the wallet: 1000 USDC + 2.60 of gas
      allInAmount: '1002.600000',
    });
  });

  it('sells: the WETH worth the notional at mid, fills below mid', () => {
    expect(find('sell', 1000)).toEqual({
      side: 'sell',
      notional: '1000',
      tokenIn: 'WETH',
      amountIn: '0.500000000000000000',
      tokenOut: 'USDC',
      amountOut: '996.503243',
      executionPrice: '1993.006486',
      spotDelta: '-6.993514',
      lpFee: '3.000000',
      priceImpactBps: '4.98',
      slippageBps: '34.96',
      // (996.50 - 2.60 gas) / 0.5 WETH
      allInPrice: '1987.806486',
      allInSlippageBps: '60.96',
      // Net proceeds: 996.50 USDC - 2.60 of gas
      allInAmount: '993.903243',
    });
  });

  it('price impact grows with size while gas weighs most on small tickets', () => {
    const buys = TICKET_SIZES.map((n) => find('buy', n));
    const slip = buys.map((q) => Number(q.slippageBps));
    const allIn = buys.map((q) => Number(q.allInSlippageBps));
    expect(slip).toEqual([...slip].sort((a, b) => a - b));
    expect(allIn).toEqual([...allIn].sort((a, b) => b - a));
    expect(slip[0]).toBeGreaterThanOrEqual(30);
  });

  it('goes negative when gas costs more than a sell returns', () => {
    const { quotes: q } = executionQuotes(base, quote, 1000n * GWEI, [10]);
    // 130k × 1000 gwei = 0.13 ETH = 260 USDC of gas on a $10 sell
    expect(Number(q[1].allInPrice)).toBeLessThan(0);
  });

  it('throws when a ticket would get nothing out, so the update is skipped', () => {
    const dust: Side = { ...base, reserve: 1n };
    expect(() => executionQuotes(dust, quote, GWEI)).toThrow('$10 is no WETH');
  });
});

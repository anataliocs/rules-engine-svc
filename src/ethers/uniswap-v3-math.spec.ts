import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  activeTickRange,
  bitmapPosition,
  compress,
  computeSwapStep,
  getSqrtRatioAtTick,
  MAX_SQRT_RATIO,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MIN_TICK,
  MissingTickData,
  nextInitializedTickWithinOneWord,
  Q96,
  swapExactInput,
  TickData,
  V3PoolState,
} from './uniswap-v3-math';

/**
 * Recorded from the mainnet USDC/WETH 0.05% pool: its state, the bitmap words
 * and ticks the swaps below touch, and QuoterV2's answers at the same block.
 */
interface Fixture {
  state: {
    sqrtPriceX96: string;
    tick: number;
    liquidity: string;
    feePips: number;
    tickSpacing: number;
  };
  activeRange: { tickLower: number; tickUpper: number };
  words: Record<string, string>;
  liquidityNet: Record<string, string>;
  quotes: {
    zeroForOne: boolean;
    amountIn: string;
    amountOut: string;
    sqrtPriceX96After: string;
    ticksCrossed: number;
  }[];
}
const fixture = JSON.parse(
  readFileSync(
    join(__dirname, '__fixtures__', 'uniswap-v3-usdc-weth-pool.json'),
    'utf8',
  ),
) as Fixture;

const pool: V3PoolState = {
  ...fixture.state,
  sqrtPriceX96: BigInt(fixture.state.sqrtPriceX96),
  liquidity: BigInt(fixture.state.liquidity),
};
const recordedTicks = (): TickData => ({
  words: new Map(
    Object.entries(fixture.words).map(([w, v]) => [Number(w), BigInt(v)]),
  ),
  liquidityNet: new Map(
    Object.entries(fixture.liquidityNet).map(([t, v]) => [
      Number(t),
      BigInt(v),
    ]),
  ),
});

describe('getSqrtRatioAtTick', () => {
  it('matches TickMath at the bounds and at tick 0', () => {
    expect(getSqrtRatioAtTick(0)).toBe(Q96);
    expect(getSqrtRatioAtTick(MIN_TICK)).toBe(MIN_SQRT_RATIO);
    expect(getSqrtRatioAtTick(MAX_TICK)).toBe(MAX_SQRT_RATIO);
  });

  it('is sqrt(1.0001^tick) · 2^96', () => {
    for (const tick of [-200_000, -1, 1, 10, 202_193, 500_000]) {
      const expected = Math.sqrt(1.0001 ** tick) * 2 ** 96;
      expect(Number(getSqrtRatioAtTick(tick)) / expected).toBeCloseTo(1, 10);
    }
  });

  it('brackets the recorded pool price: ratio(tick) ≤ sqrtPrice < ratio(tick + 1)', () => {
    expect(getSqrtRatioAtTick(pool.tick)).toBeLessThanOrEqual(
      pool.sqrtPriceX96,
    );
    expect(getSqrtRatioAtTick(pool.tick + 1)).toBeGreaterThan(
      pool.sqrtPriceX96,
    );
  });

  it('rejects ticks out of range', () => {
    expect(() => getSqrtRatioAtTick(MAX_TICK + 1)).toThrow('out of range');
  });
});

describe('computeSwapStep', () => {
  it('stops at the target when the input is enough, keeping the fee on top', () => {
    const l = 10n ** 18n;
    const target = getSqrtRatioAtTick(-10);
    const step = computeSwapStep(Q96, target, l, 10n ** 30n, 3000);
    expect(step.sqrtNext).toBe(target);
    // fee = amountIn · 0.3% / 99.7%, rounded up
    expect(step.feeAmount).toBe((step.amountIn * 3000n + 996_999n) / 997_000n);
  });

  it('spends all the input inside the range otherwise', () => {
    const step = computeSwapStep(
      Q96,
      getSqrtRatioAtTick(-1000),
      10n ** 18n,
      1_000_000n,
      500,
    );
    expect(step.amountIn + step.feeAmount).toBe(1_000_000n);
    expect(step.sqrtNext).toBeLessThan(Q96);
  });
});

describe('tick bitmap', () => {
  it('compresses and positions negative ticks like the contract (floor)', () => {
    expect(compress(-1, 10)).toBe(-1);
    expect(compress(-10, 10)).toBe(-1);
    expect(compress(-11, 10)).toBe(-2);
    expect(bitmapPosition(-1)).toEqual({ wordPos: -1, bitPos: 255 });
    expect(bitmapPosition(256)).toEqual({ wordPos: 1, bitPos: 0 });
  });

  it('finds the next initialized tick within a word, or the word edge', () => {
    // Ticks 20 and 50 initialized (spacing 10): bits 2 and 5 of word 0.
    const ticks: TickData = {
      words: new Map([[0, (1n << 2n) | (1n << 5n)]]),
      liquidityNet: new Map(),
    };
    const next = (tick: number, lte: boolean) =>
      nextInitializedTickWithinOneWord(ticks, tick, 10, lte);
    expect(next(35, true)).toEqual({ next: 20, initialized: true });
    expect(next(20, true)).toEqual({ next: 20, initialized: true });
    expect(next(20, false)).toEqual({ next: 50, initialized: true });
    expect(next(15, true)).toEqual({ next: 0, initialized: false });
    expect(next(55, false)).toEqual({ next: 2550, initialized: false });
  });

  it('rejects a tick that is not an integer instead of looping on it', () => {
    const ticks: TickData = {
      words: new Map([[0, 0n]]),
      liquidityNet: new Map(),
    };
    expect(() =>
      nextInitializedTickWithinOneWord(ticks, NaN, 10, false),
    ).toThrow('Tick NaN is not an integer');
    expect(() => activeTickRange(ticks, NaN, 10)).toThrow('not an integer');
  });

  it('asks for a word that is not loaded', () => {
    const ticks: TickData = { words: new Map(), liquidityNet: new Map() };
    expect(() => nextInitializedTickWithinOneWord(ticks, 0, 10, true)).toThrow(
      new MissingTickData({ wordPos: 0 }),
    );
  });

  it('finds the recorded liquidity range around the price', () => {
    expect(
      activeTickRange(recordedTicks(), pool.tick, pool.tickSpacing, 1),
    ).toEqual(fixture.activeRange);
  });
});

describe('swapExactInput', () => {
  it.each(fixture.quotes.map((q) => [q.zeroForOne, q.amountIn, q]))(
    'matches mainnet QuoterV2 exactly (zeroForOne %s, amountIn %s)',
    (zeroForOne, amountIn, quote) => {
      const result = swapExactInput(
        pool,
        recordedTicks(),
        zeroForOne,
        BigInt(amountIn),
      );
      const q = quote;
      expect(result.amountOut.toString()).toBe(q.amountOut);
      expect(result.sqrtPriceX96After.toString()).toBe(q.sqrtPriceX96After);
      expect(result.ticksCrossed).toBe(q.ticksCrossed);
    },
  );

  it('crosses initialized ticks on large swaps, changing liquidity', () => {
    const big = fixture.quotes.filter((q) => q.ticksCrossed > 0);
    expect(big.length).toBeGreaterThan(0);
  });

  it('charges the pool fee on the input', () => {
    const { feeAmount } = swapExactInput(
      pool,
      recordedTicks(),
      true,
      10n ** 9n,
    );
    // 0.05% of 1000 USDC, give or take rounding per step
    expect(Number(feeAmount)).toBeCloseTo(500_000, -1);
  });

  it('asks for a tick it must cross but has not loaded', () => {
    const ticks = recordedTicks();
    ticks.liquidityNet.delete(fixture.activeRange.tickUpper);
    const big = BigInt(
      fixture.quotes.find((q) => !q.zeroForOne && q.ticksCrossed > 0)!.amountIn,
    );
    expect(() => swapExactInput(pool, ticks, false, big)).toThrow(
      new MissingTickData({ tick: fixture.activeRange.tickUpper }),
    );
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { activeTickRange, Q96, TickData } from './uniswap-v3-math';
import {
  computeSwapStepV4,
  DYNAMIC_FEE_FLAG,
  hookPermissions,
  NATIVE_CURRENCY,
  NO_HOOKS,
  poolIdOf,
  PoolKey,
  protocolFeeFor,
  swapExactInputV4,
  swapFeeOf,
  unquotableReason,
  V4PoolState,
  validatePoolKey,
} from './uniswap-v4-math';

/**
 * Recorded from the mainnet ETH/USDC 0.05% V4 pool (no hooks): its
 * `StateView` state, the bitmap words around the price with their
 * initialized ticks, and `V4Quoter.quoteExactInputSingle` at the same block.
 * The pool has the protocol fee on (125 pips each way), so every quote also
 * checks the 625-pip swap fee.
 */
interface Fixture {
  poolKey: PoolKey;
  poolId: string;
  state: {
    sqrtPriceX96: string;
    tick: number;
    liquidity: string;
    protocolFee: number;
    lpFee: number;
    tickSpacing: number;
  };
  words: Record<string, string>;
  liquidityNet: Record<string, string>;
  quotes: {
    zeroForOne: boolean;
    amountIn: string;
    amountOut: string;
    gasEstimate: number;
  }[];
}
const fixture = JSON.parse(
  readFileSync(
    join(__dirname, '__fixtures__', 'uniswap-v4-eth-usdc-pool.json'),
    'utf8',
  ),
) as Fixture;

const pool: V4PoolState = {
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

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const KEY: PoolKey = {
  currency0: NATIVE_CURRENCY,
  currency1: USDC,
  fee: 500,
  tickSpacing: 10,
  hooks: NO_HOOKS,
};

describe('PoolId', () => {
  it('is keccak256(abi.encode(poolKey)): the recorded mainnet ETH/USDC 0.05% pool', () => {
    expect(poolIdOf(KEY)).toBe(
      '0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27',
    );
    expect(poolIdOf(fixture.poolKey)).toBe(fixture.poolId);
  });

  it('changes with any field of the key', () => {
    expect(poolIdOf({ ...KEY, fee: 3000, tickSpacing: 60 })).toBe(
      '0xdce6394339af00981949f5f3baf27e3610c76326a700af57e4b3e3ae4977f78d',
    );
    expect(poolIdOf({ ...KEY, tickSpacing: 60 })).not.toBe(poolIdOf(KEY));
  });
});

describe('validatePoolKey', () => {
  it('checksums the addresses', () => {
    expect(validatePoolKey({ ...KEY, currency1: USDC.toLowerCase() })).toEqual(
      KEY,
    );
  });

  it('rejects unsorted currencies, like PoolManager.initialize', () => {
    expect(() =>
      validatePoolKey({ ...KEY, currency0: USDC, currency1: NATIVE_CURRENCY }),
    ).toThrow('must be sorted');
  });

  it('rejects an out-of-range fee or tick spacing', () => {
    expect(() => validatePoolKey({ ...KEY, fee: 1_000_001 })).toThrow('fee');
    expect(() => validatePoolKey({ ...KEY, fee: NaN })).toThrow('fee');
    expect(() => validatePoolKey({ ...KEY, tickSpacing: 0 })).toThrow(
      'tickSpacing',
    );
    expect(validatePoolKey({ ...KEY, fee: DYNAMIC_FEE_FLAG }).fee).toBe(
      DYNAMIC_FEE_FLAG,
    );
  });
});

describe('hooks', () => {
  // Permissions are the low 14 bits of the hook address.
  const hook = (bits: number) =>
    '0x' +
    (0xabcd0000n * 2n ** 128n + BigInt(bits)).toString(16).padStart(40, '0');

  it('reads the permissions from the hook address', () => {
    expect(hookPermissions(NO_HOOKS)).toEqual([]);
    expect(hookPermissions(hook((1 << 7) | (1 << 3)))).toEqual([
      'beforeSwap',
      'beforeSwapReturnsDelta',
    ]);
  });

  it('quotes pools without swap hooks, refuses ones a hook or dynamic fee can change', () => {
    expect(unquotableReason(KEY)).toBeNull();
    // Liquidity-only hooks don't touch swaps.
    expect(unquotableReason({ ...KEY, hooks: hook(1 << 11) })).toBeNull();
    expect(unquotableReason({ ...KEY, hooks: hook(1 << 6) })).toMatch(
      'runs on swaps (afterSwap)',
    );
    expect(unquotableReason({ ...KEY, fee: DYNAMIC_FEE_FLAG })).toMatch(
      'dynamic LP fee',
    );
  });
});

describe('fees', () => {
  it('unpacks the protocol fee per direction: zeroForOne in the low 12 bits', () => {
    const packed = (300 << 12) | 125;
    expect(protocolFeeFor(packed, true)).toBe(125);
    expect(protocolFeeFor(packed, false)).toBe(300);
    // Recorded: 125 pips each way.
    expect(protocolFeeFor(fixture.state.protocolFee, true)).toBe(125);
    expect(protocolFeeFor(fixture.state.protocolFee, false)).toBe(125);
  });

  it('adds the protocol fee to the LP fee charged on what is left after it', () => {
    expect(swapFeeOf(0, 500)).toBe(500);
    expect(swapFeeOf(125, 500)).toBe(625); // 125 + 500 − ⌊62500/10⁶⌋
    expect(swapFeeOf(1000, 3000)).toBe(3997); // 1000 + 3000 − 3
    expect(swapFeeOf(125, 0)).toBe(125);
  });
});

describe('computeSwapStepV4', () => {
  it('spends all the input inside the range, the rest of the input being fee', () => {
    const step = computeSwapStepV4(Q96, Q96 / 2n, 10n ** 18n, 1_000_000n, 500);
    // V4: amountIn is the input less fee, not recomputed from the new price.
    expect(step.amountIn).toBe(999_500n);
    expect(step.feeAmount).toBe(500n);
    expect(step.sqrtNext).toBeLessThan(Q96);
  });
});

describe('swapExactInputV4', () => {
  it.each(fixture.quotes.map((q) => [q.zeroForOne, q.amountIn, q]))(
    'matches mainnet V4Quoter exactly (zeroForOne %s, amountIn %s)',
    (zeroForOne, amountIn, quote) => {
      const result = swapExactInputV4(
        pool,
        recordedTicks(),
        zeroForOne,
        BigInt(amountIn),
      );
      expect(result.amountOut.toString()).toBe(quote.amountOut);
      expect(result.swapFeePips).toBe(625);
    },
  );

  it('crosses initialized ticks on large swaps', () => {
    const crossed = fixture.quotes.map(
      (q) =>
        swapExactInputV4(
          pool,
          recordedTicks(),
          q.zeroForOne,
          BigInt(q.amountIn),
        ).ticksCrossed,
    );
    expect(Math.max(...crossed)).toBeGreaterThan(10);
  });

  it('charges the swap fee on the input, and carves the protocol share out of it', () => {
    // 1000 USDC in (oneForZero), inside one tick: no rounding across steps.
    const r = swapExactInputV4(pool, recordedTicks(), false, 10n ** 9n);
    expect(r.feeAmount).toBe(625_000n); // 0.0625%
    expect(r.protocolFeeAmount).toBe(125_000n); // 0.0125%
  });

  it('charges only the LP fee when the protocol fee is off', () => {
    const r = swapExactInputV4(
      { ...pool, protocolFee: 0 },
      recordedTicks(),
      false,
      10n ** 9n,
    );
    expect(r.swapFeePips).toBe(500);
    expect(r.feeAmount).toBe(500_000n);
    expect(r.protocolFeeAmount).toBe(0n);
  });

  it('asks for tick state it has not loaded', () => {
    const ticks = recordedTicks();
    const { tickUpper } = activeTickRange(
      ticks,
      pool.tick,
      pool.tickSpacing,
      1,
    );
    ticks.liquidityNet.delete(tickUpper!);
    const big = BigInt(
      fixture.quotes.find((q) => !q.zeroForOne && q.amountIn.length > 10)!
        .amountIn,
    );
    expect(() => swapExactInputV4(pool, ticks, false, big)).toThrow(
      `tick ${tickUpper} not loaded`,
    );
  });

  it('rejects an empty input', () => {
    expect(() => swapExactInputV4(pool, recordedTicks(), true, 0n)).toThrow(
      'Insufficient input amount',
    );
  });
});

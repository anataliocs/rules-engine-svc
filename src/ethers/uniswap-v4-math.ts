/**
 * Uniswap V4 math: pool identity (`PoolKey` → `PoolId`), hook permissions,
 * the swap fee (LP fee plus protocol fee), and an exact-input swap simulated
 * in memory exactly as `PoolManager.swap` → `Pool.swap` computes it.
 *
 * V4 keeps V3's concentrated-liquidity curve, so the tick and price
 * primitives (`TickMath`, `SqrtPriceMath`, the bitmap walk) are reused from
 * `uniswap-v3-math.ts`. What differs, and lives here:
 *
 * - Every pool lives in the singleton `PoolManager`, identified by
 *   `keccak256(abi.encode(poolKey))`, not by a contract address.
 * - The fee is `lpFee` from `slot0` (not an immutable `fee()`), plus a
 *   per-direction protocol fee: `swapFee = protocolFee + lpFee − protocolFee·lpFee/10⁶`.
 * - `SwapMath.computeSwapStep`: when the input runs out inside a step, V4
 *   takes `amountIn = amountRemainingLessFee` and the rest as fee (V3
 *   recomputes `amountIn` from the new price). The output is the same; the
 *   fee split can differ by a wei.
 * - Per step, the protocol's share `(amountIn + feeAmount)·protocolFee/10⁶`
 *   is carved out of the fee (rounded down, favouring LPs).
 *
 * @see https://github.com/Uniswap/v4-core/blob/main/src/types/PoolId.sol
 * @see https://github.com/Uniswap/v4-core/blob/main/src/libraries/Hooks.sol
 * @see https://github.com/Uniswap/v4-core/blob/main/src/libraries/LPFeeLibrary.sol
 * @see https://github.com/Uniswap/v4-core/blob/main/src/libraries/ProtocolFeeLibrary.sol
 * @see https://github.com/Uniswap/v4-core/blob/main/src/libraries/SwapMath.sol
 * @see https://github.com/Uniswap/v4-core/blob/main/src/libraries/Pool.sol (`swap`)
 */
import { AbiCoder, getAddress, keccak256 } from 'ethers';
import {
  getAmount0Delta,
  getAmount1Delta,
  getNextSqrtPriceFromInput,
  getSqrtRatioAtTick,
  MAX_SQRT_RATIO,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MIN_TICK,
  MissingTickData,
  nextInitializedTickWithinOneWord,
  TickData,
} from './uniswap-v3-math';

/** `Currency` for native ETH: the zero address, which sorts first in any pair. */
export const NATIVE_CURRENCY = '0x0000000000000000000000000000000000000000';
/** `hooks` of a pool without hooks. */
export const NO_HOOKS = '0x0000000000000000000000000000000000000000';

/** Fees are in hundredths of a basis point (pips): 500 = 0.05%. */
export const MAX_LP_FEE = 1_000_000;
const PIPS = 1_000_000n;
/** `PoolKey.fee` of a dynamic-fee pool: its hook sets `lpFee` at will. */
export const DYNAMIC_FEE_FLAG = 0x800000;
/** A swap that needs more steps than this is refused rather than looped on. */
const MAX_SWAP_STEPS = 1000;

/** The five fields that identify a V4 pool. */
export interface PoolKey {
  /** Lower-sorted currency; `NATIVE_CURRENCY` for ETH */
  currency0: string;
  currency1: string;
  /** Initial LP fee in pips, or `DYNAMIC_FEE_FLAG` */
  fee: number;
  tickSpacing: number;
  /** Hook contract, or `NO_HOOKS` */
  hooks: string;
}

/** `PoolIdLibrary.toId`: `keccak256(abi.encode(poolKey))`. */
export function poolIdOf(key: PoolKey): string {
  return keccak256(
    AbiCoder.defaultAbiCoder().encode(
      ['address', 'address', 'uint24', 'int24', 'address'],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

/**
 * Hook permissions are the low 14 bits of the hook's address (`Hooks.sol`):
 * the `PoolManager` calls a hook only where its address has the bit set.
 */
export const HOOK_FLAGS = {
  beforeInitialize: 1 << 13,
  afterInitialize: 1 << 12,
  beforeAddLiquidity: 1 << 11,
  afterAddLiquidity: 1 << 10,
  beforeRemoveLiquidity: 1 << 9,
  afterRemoveLiquidity: 1 << 8,
  beforeSwap: 1 << 7,
  afterSwap: 1 << 6,
  beforeDonate: 1 << 5,
  afterDonate: 1 << 4,
  beforeSwapReturnsDelta: 1 << 3,
  afterSwapReturnsDelta: 1 << 2,
  afterAddLiquidityReturnsDelta: 1 << 1,
  afterRemoveLiquidityReturnsDelta: 1 << 0,
} as const;

export type HookPermission = keyof typeof HOOK_FLAGS;

/** The permissions encoded in a hook address. */
export function hookPermissions(hooks: string): HookPermission[] {
  const bits = Number(BigInt(hooks) & 0x3fffn);
  return (Object.keys(HOOK_FLAGS) as HookPermission[]).filter(
    (name) => bits & HOOK_FLAGS[name],
  );
}

/**
 * Why a pool's swaps can't be quoted from its curve alone, or `null` when
 * they can. A hook that runs on swaps can change what a swap pays or gets
 * (its own deltas, a fee override, trading against the pool first), and a
 * dynamic-fee pool's `lpFee` can change without any event. Liquidity-only
 * hooks are fine: they don't touch swaps.
 */
export function unquotableReason(key: PoolKey): string | null {
  if ((key.fee & DYNAMIC_FEE_FLAG) !== 0) {
    return 'it has a dynamic LP fee, which its hook can change without an event';
  }
  const swapHooks = hookPermissions(key.hooks).filter((p) =>
    (
      [
        'beforeSwap',
        'afterSwap',
        'beforeSwapReturnsDelta',
        'afterSwapReturnsDelta',
      ] as HookPermission[]
    ).includes(p),
  );
  return swapHooks.length === 0
    ? null
    : `its hook ${key.hooks} runs on swaps (${swapHooks.join(', ')})`;
}

/** Checks a `PoolKey` the way `PoolManager.initialize` would; returns it checksummed. */
export function validatePoolKey(key: PoolKey): PoolKey {
  const currency0 = getAddress(key.currency0);
  const currency1 = getAddress(key.currency1);
  if (BigInt(currency0) >= BigInt(currency1)) {
    throw new Error(
      `PoolKey currencies must be sorted: ${currency0} is not below ${currency1}`,
    );
  }
  if (
    !Number.isInteger(key.tickSpacing) ||
    key.tickSpacing < 1 ||
    key.tickSpacing > 32767
  ) {
    throw new Error(`PoolKey tickSpacing ${key.tickSpacing} out of range`);
  }
  if (
    key.fee !== DYNAMIC_FEE_FLAG &&
    (!Number.isInteger(key.fee) || key.fee < 0 || key.fee > MAX_LP_FEE)
  ) {
    throw new Error(`PoolKey fee ${key.fee} out of range`);
  }
  return { ...key, currency0, currency1, hooks: getAddress(key.hooks) };
}

/**
 * `slot0.protocolFee` packs two 12-bit fees in pips: the low 12 bits for
 * `zeroForOne` swaps, the high 12 for `oneForZero` (`ProtocolFeeLibrary`).
 */
export function protocolFeeFor(protocolFee: number, zeroForOne: boolean) {
  return zeroForOne ? protocolFee & 0xfff : (protocolFee >> 12) & 0xfff;
}

/**
 * `ProtocolFeeLibrary.calculateSwapFee`: the total fee a swap pays, in pips.
 * The protocol takes its cut first, the LP fee applies to the rest:
 * `protocolFee + lpFee − protocolFee·lpFee/10⁶`, rounded down.
 */
export function swapFeeOf(protocolFee: number, lpFee: number): number {
  if (protocolFee === 0) return lpFee;
  return protocolFee + lpFee - Math.floor((protocolFee * lpFee) / MAX_LP_FEE);
}

/** A V4 pool's price state, from `StateView` or a `Swap` log plus `slot0`'s fees. */
export interface V4PoolState {
  sqrtPriceX96: bigint;
  tick: number;
  /** In-range liquidity */
  liquidity: bigint;
  /** `slot0.lpFee` in pips */
  lpFee: number;
  /** `slot0.protocolFee`: both directions packed, see `protocolFeeFor` */
  protocolFee: number;
  tickSpacing: number;
}

const mulDivRoundingUp = (a: bigint, b: bigint, d: bigint) =>
  (a * b + d - 1n) / d;

/** V4 `SwapMath.computeSwapStep` for an exact input. */
export function computeSwapStepV4(
  sqrtCurrent: bigint,
  sqrtTarget: bigint,
  l: bigint,
  amountRemaining: bigint,
  feePips: number,
): {
  sqrtNext: bigint;
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
} {
  const fee = BigInt(feePips);
  const zeroForOne = sqrtCurrent >= sqrtTarget;
  const remainingLessFee = (amountRemaining * (PIPS - fee)) / PIPS;
  let amountIn = zeroForOne
    ? getAmount0Delta(sqrtTarget, sqrtCurrent, l, true)
    : getAmount1Delta(sqrtCurrent, sqrtTarget, l, true);
  let sqrtNext: bigint;
  let feeAmount: bigint;
  if (remainingLessFee >= amountIn) {
    sqrtNext = sqrtTarget;
    feeAmount =
      fee === PIPS ? amountIn : mulDivRoundingUp(amountIn, fee, PIPS - fee);
  } else {
    amountIn = remainingLessFee;
    sqrtNext = getNextSqrtPriceFromInput(
      sqrtCurrent,
      l,
      remainingLessFee,
      zeroForOne,
    );
    feeAmount = amountRemaining - amountIn;
  }
  const amountOut = zeroForOne
    ? getAmount1Delta(sqrtNext, sqrtCurrent, l, false)
    : getAmount0Delta(sqrtCurrent, sqrtNext, l, false);
  return { sqrtNext, amountIn, amountOut, feeAmount };
}

/**
 * Simulates `Pool.swap` for an exact input, step by step across initialized
 * ticks, against in-memory tick state, with the default price limit (like
 * `V4Quoter`). Throws `MissingTickData` when it walks past what `ticks`
 * holds, and refuses a swap the pool can't fill in full.
 *
 * @param zeroForOne  currency0 in, currency1 out (the price, currency1 per currency0, falls)
 * @returns `feeAmount` is the whole swap fee; `protocolFeeAmount` the protocol's part of it
 */
export function swapExactInputV4(
  pool: V4PoolState,
  ticks: TickData,
  zeroForOne: boolean,
  amountIn: bigint,
): {
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  protocolFeeAmount: bigint;
  swapFeePips: number;
  ticksCrossed: number;
  sqrtPriceX96After: bigint;
} {
  if (amountIn <= 0n) throw new Error('Insufficient input amount');
  const protocolFee = protocolFeeFor(pool.protocolFee, zeroForOne);
  const swapFee = swapFeeOf(protocolFee, pool.lpFee);
  if (swapFee >= MAX_LP_FEE) throw new Error('Swap fee is 100%');
  const limit = zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n;
  let remaining = amountIn;
  let amountOut = 0n;
  let feeAmount = 0n;
  let protocolFeeAmount = 0n;
  let ticksCrossed = 0;
  let { sqrtPriceX96: sqrtP, tick, liquidity } = pool;

  for (let steps = 0; remaining > 0n && sqrtP !== limit; steps++) {
    if (steps === MAX_SWAP_STEPS) throw new Error('Swap needs too many steps');
    const found = nextInitializedTickWithinOneWord(
      ticks,
      tick,
      pool.tickSpacing,
      zeroForOne,
    );
    const next = Math.min(Math.max(found.next, MIN_TICK), MAX_TICK);
    const sqrtNext = getSqrtRatioAtTick(next);
    // SwapMath.getSqrtPriceTarget
    const target = (zeroForOne ? sqrtNext < limit : sqrtNext > limit)
      ? limit
      : sqrtNext;
    const step = computeSwapStepV4(
      sqrtP,
      target,
      liquidity,
      remaining,
      swapFee,
    );
    sqrtP = step.sqrtNext;
    remaining -= step.amountIn + step.feeAmount;
    amountOut += step.amountOut;
    feeAmount += step.feeAmount;
    if (protocolFee > 0) {
      protocolFeeAmount +=
        swapFee === protocolFee
          ? step.feeAmount // no LP fee: the whole fee is the protocol's
          : ((step.amountIn + step.feeAmount) * BigInt(protocolFee)) / PIPS;
    }

    if (sqrtP === sqrtNext) {
      if (found.initialized) {
        const net = ticks.liquidityNet.get(next);
        if (net === undefined) throw new MissingTickData({ tick: next });
        liquidity += zeroForOne ? -net : net;
        if (liquidity < 0n)
          throw new Error(`Negative liquidity at tick ${next}`);
        ticksCrossed++;
      }
      tick = zeroForOne ? next - 1 : next;
    }
    // Otherwise the input ran out inside this step: the loop ends.
  }
  // Pool.swap fills an exact input partially at the price limit; a quote
  // for the full ticket would be wrong, so refuse it.
  if (remaining > 0n) throw new Error('Swap reached the price limit');
  return {
    amountIn,
    amountOut,
    feeAmount,
    protocolFeeAmount,
    swapFeePips: swapFee,
    ticksCrossed,
    sqrtPriceX96After: sqrtP,
  };
}

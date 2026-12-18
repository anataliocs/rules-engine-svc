/**
 * Uniswap V3 core math, ported to bigint so a swap can be simulated in
 * memory exactly as the pool contract computes it.
 *
 * @see https://github.com/Uniswap/v3-core/blob/main/contracts/libraries/TickMath.sol
 * @see https://github.com/Uniswap/v3-core/blob/main/contracts/libraries/SqrtPriceMath.sol
 * @see https://github.com/Uniswap/v3-core/blob/main/contracts/libraries/SwapMath.sol
 * @see https://github.com/Uniswap/v3-core/blob/main/contracts/libraries/TickBitmap.sol
 * @see https://github.com/Uniswap/v3-core/blob/main/contracts/UniswapV3Pool.sol (`swap`)
 */

export const Q96 = 1n << 96n;
export const Q192 = Q96 * Q96;
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
export const MIN_SQRT_RATIO = 4295128739n;
export const MAX_SQRT_RATIO =
  1461446703485210103287273052203988822378723970342n;
const MAX_UINT160 = (1n << 160n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;
/** Fees are in hundredths of a basis point: 500 = 0.05%. */
const FEE_DENOMINATOR = 1_000_000n;
/** A swap that needs more steps than this is refused rather than looped on. */
const MAX_SWAP_STEPS = 1000;

/** The pool's price state, from `slot0()` + `liquidity()` or a `Swap` log. */
export interface V3PoolState {
  sqrtPriceX96: bigint;
  tick: number;
  /** In-range liquidity */
  liquidity: bigint;
  /** e.g. 500 = 0.05% */
  feePips: number;
  tickSpacing: number;
}

/**
 * The part of the pool's tick state loaded into memory: `tickBitmap` words
 * by word position, and `liquidityNet` by tick for initialized ticks.
 */
export interface TickData {
  words: Map<number, bigint>;
  liquidityNet: Map<number, bigint>;
}

/**
 * Thrown when a computation needs tick state that isn't loaded. The caller
 * loads the named word or tick and runs the computation again.
 */
export class MissingTickData extends Error {
  constructor(readonly need: { wordPos: number } | { tick: number }) {
    super(
      'wordPos' in need
        ? `tickBitmap word ${need.wordPos} not loaded`
        : `tick ${need.tick} not loaded`,
    );
  }
}

const mulDivRoundingUp = (a: bigint, b: bigint, d: bigint) =>
  (a * b + d - 1n) / d;
const divRoundingUp = (a: bigint, d: bigint) => (a + d - 1n) / d;

/** `TickMath.getSqrtRatioAtTick`: `sqrt(1.0001^tick) · 2^96`, rounded up. */
export function getSqrtRatioAtTick(tick: number): bigint {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) {
    throw new Error(`Tick ${tick} out of range`);
  }
  const absTick = Math.abs(tick);
  let ratio =
    absTick & 0x1
      ? 0xfffcb933bd6fad37aa2d162d1a594001n
      : 0x100000000000000000000000000000000n;
  const factors: [number, bigint][] = [
    [0x2, 0xfff97272373d413259a46990580e213an],
    [0x4, 0xfff2e50f5f656932ef12357cf3c7fdccn],
    [0x8, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
    [0x10, 0xffcb9843d60f6159c9db58835c926644n],
    [0x20, 0xff973b41fa98c081472e6896dfb254c0n],
    [0x40, 0xff2ea16466c96a3843ec78b326b52861n],
    [0x80, 0xfe5dee046a99a2a811c461f1969c3053n],
    [0x100, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
    [0x200, 0xf987a7253ac413176f2b074cf7815e54n],
    [0x400, 0xf3392b0822b70005940c7a398e4b70f3n],
    [0x800, 0xe7159475a2c29b7443b29c7fa6e889d9n],
    [0x1000, 0xd097f3bdfd2022b8845ad8f792aa5825n],
    [0x2000, 0xa9f746462d870fdf8a65dc1f90e061e5n],
    [0x4000, 0x70d869a156d2a1b890bb3df62baf32f7n],
    [0x8000, 0x31be135f97d08fd981231505542fcfa6n],
    [0x10000, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
    [0x20000, 0x5d6af8dedb81196699c329225ee604n],
    [0x40000, 0x2216e584f5fa1ea926041bedfe98n],
    [0x80000, 0x48a170391f7dc42444e8fa2n],
  ];
  for (const [bit, factor] of factors) {
    if (absTick & bit) ratio = (ratio * factor) >> 128n;
  }
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

/** `SqrtPriceMath.getAmount0Delta`: token0 between two prices at liquidity `l`. */
export function getAmount0Delta(
  sqrtA: bigint,
  sqrtB: bigint,
  l: bigint,
  roundUp: boolean,
): bigint {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  if (sqrtA <= 0n) throw new Error('sqrtPrice must be positive');
  const numerator1 = l << 96n;
  const numerator2 = sqrtB - sqrtA;
  return roundUp
    ? divRoundingUp(mulDivRoundingUp(numerator1, numerator2, sqrtB), sqrtA)
    : (numerator1 * numerator2) / sqrtB / sqrtA;
}

/** `SqrtPriceMath.getAmount1Delta`: token1 between two prices at liquidity `l`. */
export function getAmount1Delta(
  sqrtA: bigint,
  sqrtB: bigint,
  l: bigint,
  roundUp: boolean,
): bigint {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  return roundUp
    ? mulDivRoundingUp(l, sqrtB - sqrtA, Q96)
    : (l * (sqrtB - sqrtA)) / Q96;
}

/** `SqrtPriceMath.getNextSqrtPriceFromInput`: the price after adding `amountIn`. */
export function getNextSqrtPriceFromInput(
  sqrtP: bigint,
  l: bigint,
  amountIn: bigint,
  zeroForOne: boolean,
): bigint {
  if (sqrtP <= 0n || l <= 0n) throw new Error('No liquidity');
  if (amountIn === 0n) return sqrtP;
  if (zeroForOne) {
    // getNextSqrtPriceFromAmount0RoundingUp(add = true)
    const numerator1 = l << 96n;
    return mulDivRoundingUp(numerator1, sqrtP, numerator1 + amountIn * sqrtP);
  }
  // getNextSqrtPriceFromAmount1RoundingDown(add = true)
  const quotient =
    amountIn <= MAX_UINT160 ? (amountIn << 96n) / l : (amountIn * Q96) / l;
  return sqrtP + quotient;
}

/** `SwapMath.computeSwapStep` for an exact input. */
export function computeSwapStep(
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
  const remainingLessFee =
    (amountRemaining * (FEE_DENOMINATOR - fee)) / FEE_DENOMINATOR;
  let amountIn = zeroForOne
    ? getAmount0Delta(sqrtTarget, sqrtCurrent, l, true)
    : getAmount1Delta(sqrtCurrent, sqrtTarget, l, true);
  const sqrtNext =
    remainingLessFee >= amountIn
      ? sqrtTarget
      : getNextSqrtPriceFromInput(sqrtCurrent, l, remainingLessFee, zeroForOne);
  const max = sqrtNext === sqrtTarget;
  let amountOut: bigint;
  if (zeroForOne) {
    if (!max) amountIn = getAmount0Delta(sqrtNext, sqrtCurrent, l, true);
    amountOut = getAmount1Delta(sqrtNext, sqrtCurrent, l, false);
  } else {
    if (!max) amountIn = getAmount1Delta(sqrtCurrent, sqrtNext, l, true);
    amountOut = getAmount0Delta(sqrtCurrent, sqrtNext, l, false);
  }
  const feeAmount = !max
    ? amountRemaining - amountIn
    : mulDivRoundingUp(amountIn, fee, FEE_DENOMINATOR - fee);
  return { sqrtNext, amountIn, amountOut, feeAmount };
}

/** `floor(tick / tickSpacing)`, like the contract's `compress`. */
export const compress = (tick: number, tickSpacing: number) =>
  Math.floor(tick / tickSpacing);

/** Position of a compressed tick in `tickBitmap`: word and bit. */
export const bitmapPosition = (compressed: number) => ({
  wordPos: compressed >> 8,
  bitPos: compressed & 0xff,
});

const msb = (x: bigint) => x.toString(2).length - 1;
const lsb = (x: bigint) => (x & -x).toString(2).length - 1;

/**
 * `TickBitmap.nextInitializedTickWithinOneWord`: the next initialized tick
 * at or below (`lte`) or above `tick` within its bitmap word, or the word's
 * edge when the word has none. Throws `MissingTickData` if the word isn't loaded.
 */
export function nextInitializedTickWithinOneWord(
  ticks: TickData,
  tick: number,
  tickSpacing: number,
  lte: boolean,
): { next: number; initialized: boolean } {
  // A NaN or fractional tick would never reach a word edge: fail instead of looping.
  if (!Number.isInteger(tick))
    throw new Error(`Tick ${tick} is not an integer`);
  const compressed = compress(tick, tickSpacing) + (lte ? 0 : 1);
  const { wordPos, bitPos } = bitmapPosition(compressed);
  const word = ticks.words.get(wordPos);
  if (word === undefined) throw new MissingTickData({ wordPos });
  const bit = 1n << BigInt(bitPos);
  const masked = lte ? word & (bit - 1n + bit) : word & ~(bit - 1n);
  const initialized = masked !== 0n;
  let offset: number;
  if (lte) offset = initialized ? msb(masked) - bitPos : -bitPos;
  else offset = initialized ? lsb(masked) - bitPos : 255 - bitPos;
  return { next: (compressed + offset) * tickSpacing, initialized };
}

/**
 * Where a swap step from `tick` heads: the next initialized tick within one
 * bitmap word (or the word's edge), clamped to the tick range, and its price.
 * Throws `MissingTickData` if the word isn't loaded.
 */
export function nextSwapTick(
  ticks: TickData,
  tick: number,
  tickSpacing: number,
  zeroForOne: boolean,
): { next: number; initialized: boolean; sqrtNext: bigint } {
  const found = nextInitializedTickWithinOneWord(
    ticks,
    tick,
    tickSpacing,
    zeroForOne,
  );
  const next = Math.min(Math.max(found.next, MIN_TICK), MAX_TICK);
  return {
    next,
    initialized: found.initialized,
    sqrtNext: getSqrtRatioAtTick(next),
  };
}

/** `SwapMath.getSqrtPriceTarget`: the next tick's price, capped at the price limit. */
export function sqrtPriceTarget(
  zeroForOne: boolean,
  sqrtNext: bigint,
  limit: bigint,
): bigint {
  const pastLimit = zeroForOne ? sqrtNext < limit : sqrtNext > limit;
  return pastLimit ? limit : sqrtNext;
}

/**
 * The pool's tick and liquidity after a swap step reached `next`, crossing it
 * when it's initialized. Throws `MissingTickData` for an unloaded tick.
 */
export function crossTick(
  ticks: TickData,
  { next, initialized }: { next: number; initialized: boolean },
  zeroForOne: boolean,
  liquidity: bigint,
): { tick: number; liquidity: bigint } {
  if (initialized) {
    const net = ticks.liquidityNet.get(next);
    if (net === undefined) throw new MissingTickData({ tick: next });
    liquidity += zeroForOne ? -net : net;
    if (liquidity < 0n) throw new Error(`Negative liquidity at tick ${next}`);
  }
  return { tick: zeroForOne ? next - 1 : next, liquidity };
}

/**
 * Simulates `UniswapV3Pool.swap` for an exact input, step by step across
 * initialized ticks, against in-memory tick state. Throws `MissingTickData`
 * when it walks past what `ticks` holds.
 *
 * @param zeroForOne  token0 in, token1 out (the price, token1 per token0, falls)
 */
export function swapExactInput(
  pool: V3PoolState,
  ticks: TickData,
  zeroForOne: boolean,
  amountIn: bigint,
): {
  amountIn: bigint;
  amountOut: bigint;
  feeAmount: bigint;
  ticksCrossed: number;
  sqrtPriceX96After: bigint;
} {
  if (amountIn <= 0n) throw new Error('Insufficient input amount');
  const limit = zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n;
  let remaining = amountIn;
  let amountOut = 0n;
  let feeAmount = 0n;
  let ticksCrossed = 0;
  let { sqrtPriceX96: sqrtP, tick, liquidity } = pool;

  let steps = 0;
  while (remaining > 0n && sqrtP !== limit) {
    if (steps++ === MAX_SWAP_STEPS)
      throw new Error('Swap needs too many steps');
    const to = nextSwapTick(ticks, tick, pool.tickSpacing, zeroForOne);
    const step = computeSwapStep(
      sqrtP,
      sqrtPriceTarget(zeroForOne, to.sqrtNext, limit),
      liquidity,
      remaining,
      pool.feePips,
    );
    sqrtP = step.sqrtNext;
    remaining -= step.amountIn + step.feeAmount;
    amountOut += step.amountOut;
    feeAmount += step.feeAmount;

    if (sqrtP === to.sqrtNext) {
      ({ tick, liquidity } = crossTick(ticks, to, zeroForOne, liquidity));
      if (to.initialized) ticksCrossed++;
    }
    // Otherwise the input ran out inside this step: the loop ends.
  }
  if (remaining > 0n) throw new Error('Swap reached the price limit');
  return {
    amountIn,
    amountOut,
    feeAmount,
    ticksCrossed,
    sqrtPriceX96After: sqrtP,
  };
}

/**
 * The nearest initialized ticks around `tick` (at or below, and above),
 * scanning loaded bitmap words up to `maxWords` away. They bound the range
 * in which the in-range liquidity is constant. `null` on a side with none
 * initialized within `maxWords`. Throws `MissingTickData` for an unloaded word.
 */
export function activeTickRange(
  ticks: TickData,
  tick: number,
  tickSpacing: number,
  maxWords = 2,
): { tickLower: number | null; tickUpper: number | null } {
  const scan = (lte: boolean): number | null => {
    let t = tick;
    const startWord = bitmapPosition(compress(tick, tickSpacing)).wordPos;
    for (;;) {
      const { next, initialized } = nextInitializedTickWithinOneWord(
        ticks,
        t,
        tickSpacing,
        lte,
      );
      if (initialized) return next;
      const word = bitmapPosition(compress(next, tickSpacing)).wordPos;
      if (Math.abs(word - startWord) >= maxWords) return null;
      if (next <= MIN_TICK || next >= MAX_TICK) return null;
      t = lte ? next - 1 : next;
    }
  };
  return { tickLower: scan(true), tickUpper: scan(false) };
}

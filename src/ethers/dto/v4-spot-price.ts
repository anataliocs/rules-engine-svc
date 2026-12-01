import { ExecutionQuote, GasEstimate } from './execution-quote';
import { TickRange } from './v3-spot-price';

/** A Uniswap V4 `PoolKey`: what the pool's `PoolId` is the hash of. */
export class V4PoolKey {
  /** `0x0000…0000`: native ETH, sorted first */
  currency0: string;
  /** USDC */
  currency1: string;
  /** Initial LP fee in hundredths of a bip: 500 = 0.05% */
  fee: number;
  tickSpacing: number;
  /** Hook contract; `0x0000…0000` for none */
  hooks: string;
}

/** A fee per trade direction, in hundredths of a bip. */
export class DirectionalFee {
  /** Paying USDC for ETH (`oneForZero`) */
  buy: number;
  /** Selling ETH for USDC (`zeroForOne`) */
  sell: number;
}

/**
 * Uniswap V4 pool state at one on-chain position. ETH is currency0 in V4
 * (native ETH is the zero address), so unlike V3 a **higher tick is a
 * higher ETH price**: `TickRange.priceLow` is at `tickLower`.
 */
export class V4SpotPrice {
  /** The singleton `PoolManager` that holds the pool and emits its events */
  poolManager: string;
  /** The `StateView` lens the state is read through */
  stateView: string;
  /** `keccak256(abi.encode(poolKey))`: the pool's id in the `PoolManager` */
  poolId: string;
  poolKey: V4PoolKey;
  /** `ETH` */
  baseToken: string;
  /** `USDC` */
  quoteToken: string;
  tickSpacing: number;
  /** `slot0.lpFee` in hundredths of a bip */
  lpFeePips: number;
  /** The protocol's cut per direction (`slot0.protocolFee`), in hundredths of a bip */
  protocolFeePips: DirectionalFee;
  /**
   * What a swap pays in total per direction:
   * `protocolFee + lpFee − protocolFee·lpFee/10⁶`, in hundredths of a bip
   */
  swapFeePips: DirectionalFee;
  /**
   * Exact mid-market price of 1 ETH in USDC from `sqrtPriceX96` (before
   * fees), rounded down to `SPOT_PRICE_DECIMALS` digits.
   */
  price: string;
  /** `sqrt(currency1/currency0) · 2^96` (raw units) as a decimal string */
  sqrtPriceX96: string;
  /** Current tick: `1.0001^tick ≤ currency1/currency0 < 1.0001^(tick+1)` */
  tick: number;
  /** In-range liquidity `L` as a decimal string */
  liquidity: string;
  /** The tick-spacing bucket the price is in */
  tickRange: TickRange;
  /**
   * Between the nearest initialized ticks around the price, where
   * `liquidity` is constant. `null` if none within one bitmap word.
   */
  liquidityRange: TickRange | null;
  /**
   * `StateView`: read when the stream starts. `Swap`: from the
   * `PoolManager` log. `ModifyLiquidity` / `ProtocolFeeUpdated`:
   * `StateView` re-read at that block.
   */
  source: 'StateView' | 'Swap' | 'ModifyLiquidity' | 'ProtocolFeeUpdated';
  /** Block the state is from */
  blockNumber: number;
  /** Transaction of the log. `null` for the start-up read. */
  transactionHash: string | null;
  /** Position of the `Swap` log in its block. `null` for a `StateView` read. */
  logIndex: number | null;
  /** ISO-8601 time the app read the state */
  timestamp: string;
}

/** The V4 spot price event plus execution quotes for each ticket size. */
export class V4SpotPriceWithQuotes extends V4SpotPrice {
  /** The LP fee in bps (5 = 0.05%); the protocol fee comes on top, see `swapFeePips` */
  lpFeeBps: number;
  /** Estimated gas for one swap that crosses no initialized tick */
  gas: GasEstimate;
  /**
   * A `buy` and a `sell` quote per ticket size, smallest first, simulated
   * tick by tick like `Pool.swap`. `lpFee` + `protocolFee` is the whole fee.
   */
  quotes: ExecutionQuote[];
}

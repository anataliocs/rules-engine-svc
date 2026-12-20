/**
 * Shared test doubles for the ethers feeds: recorded mainnet pool state and
 * an in-memory `EthersSdkService`. Used by specs only (excluded from the build).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  LiquidityChangeListener,
  PairReserves,
  PoolLog,
  SwapAmounts,
  SwapListener,
  SyncListener,
  SyncLog,
  V2SwapAmounts,
  V2SwapListener,
  V3PriceState,
  V4PoolChangeListener,
  V4PriceState,
  V4SwapListener,
} from '../../etherssdk/ethers.sdk.service';
import {
  UNISWAP_V2_USDC_WETH_PAIR,
  UNISWAP_V3_USDC_WETH_POOL,
  UNISWAP_V4_ETH_USDC_POOL_KEY,
  UNISWAP_V4_POOL_MANAGER,
  UNISWAP_V4_STATE_VIEW,
  USDC_WETH,
} from '../ethers.service';
import { PoolKey } from '../uniswap-v4-math';

/** Recorded mainnet reserves (USDC 6 decimals, WETH 18) → 1667.135151 USDC per WETH. */
export const R0 = 8305330471917n;
export const R1 = 4981797943927775195160n;
/** Reserves for an arbitrary other price, 2000 USDC per WETH. */
export const usdc = (n: number) => BigInt(n) * 10n ** 6n;
export const weth = (n: number) => BigInt(n) * 10n ** 18n;

export const BLOCK = 26531503;
export const GAS_PRICE = 2n * 10n ** 9n; // 2 gwei

/** Recorded mainnet USDC/WETH 0.05% V3 pool (see uniswap-v3-math.spec.ts). */
export const V3 = JSON.parse(
  readFileSync(join(__dirname, 'uniswap-v3-usdc-weth-pool.json'), 'utf8'),
) as {
  state: { sqrtPriceX96: string; tick: number; liquidity: string };
  words: Record<string, string>;
  liquidityNet: Record<string, string>;
  quotes: {
    zeroForOne: boolean;
    amountIn: string;
    amountOut: string;
    sqrtPriceX96After: string;
  }[];
};
export const V3_STATE: V3PriceState = {
  sqrtPriceX96: BigInt(V3.state.sqrtPriceX96),
  tick: V3.state.tick,
  liquidity: BigInt(V3.state.liquidity),
};

/** Recorded mainnet ETH/USDC 0.05% V4 pool (see uniswap-v4-math.spec.ts). */
export const V4 = JSON.parse(
  readFileSync(join(__dirname, 'uniswap-v4-eth-usdc-pool.json'), 'utf8'),
) as {
  poolId: string;
  state: {
    sqrtPriceX96: string;
    tick: number;
    liquidity: string;
    protocolFee: number;
    lpFee: number;
  };
  words: Record<string, string>;
  liquidityNet: Record<string, string>;
  quotes: { zeroForOne: boolean; amountIn: string; amountOut: string }[];
};
export const V4_STATE: V4PriceState = {
  sqrtPriceX96: BigInt(V4.state.sqrtPriceX96),
  tick: V4.state.tick,
  liquidity: BigInt(V4.state.liquidity),
  protocolFee: V4.state.protocolFee,
  lpFee: V4.state.lpFee,
};

const poolLog = (transactionHash: string): PoolLog => ({
  blockNumber: BLOCK + 1,
  transactionHash,
  logIndex: 0,
});

/**
 * In-memory stand-in for `EthersSdkService`: `sync()` plays a `Sync` log to
 * the registered listeners, `disconnect()` plays a closed socket.
 */
export class FakeEthersSdk {
  readonly pairAddress = UNISWAP_V2_USDC_WETH_PAIR;
  readonly listeners = new Set<SyncListener>();
  readonly disconnectListeners = new Set<() => void>();
  tokens = {
    token0: USDC_WETH.token0.address,
    token1: USDC_WETH.token1.address,
  };

  getTokens = jest.fn(() => Promise.resolve(this.tokens));
  getBlockNumber = jest.fn(() => Promise.resolve(BLOCK));
  getGasPrice = jest.fn(() => Promise.resolve(GAS_PRICE));
  getReserves = jest.fn((): Promise<PairReserves> =>
    Promise.resolve({ reserve0: R0, reserve1: R1, blockTimestampLast: 0 }),
  );
  onSync = jest.fn((listener: SyncListener) => {
    this.listeners.add(listener);
    return Promise.resolve();
  });
  offSync = jest.fn((listener: SyncListener) => {
    this.listeners.delete(listener);
    return Promise.resolve();
  });
  onDisconnect = jest.fn((listener: () => void) => {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  });

  // V2 pair Swap, Mint and Burn (trade volume).
  readonly v2SwapListeners = new Set<V2SwapListener>();
  readonly v2LiquidityListeners = new Set<LiquidityChangeListener>();
  onV2Swap = jest.fn((listener: V2SwapListener) => {
    this.v2SwapListeners.add(listener);
    return Promise.resolve();
  });
  offV2Swap = jest.fn((listener: V2SwapListener) => {
    this.v2SwapListeners.delete(listener);
    return Promise.resolve();
  });
  onV2LiquidityChange = jest.fn((listener: LiquidityChangeListener) => {
    this.v2LiquidityListeners.add(listener);
    return Promise.resolve();
  });
  offV2LiquidityChange = jest.fn((listener: LiquidityChangeListener) => {
    this.v2LiquidityListeners.delete(listener);
    return Promise.resolve();
  });

  v2Swap(amounts: Partial<V2SwapAmounts>, log: Partial<PoolLog> = {}) {
    const swap: V2SwapAmounts = {
      amount0In: 0n,
      amount1In: 0n,
      amount0Out: 0n,
      amount1Out: 0n,
      ...amounts,
    };
    const full = { ...poolLog('0xv2swap'), ...log };
    this.v2SwapListeners.forEach((l) => l(swap, full));
  }

  v2Liquidity(event: 'Mint' | 'Burn', log: Partial<PoolLog> = {}) {
    const full = { ...poolLog('0xv2liquidity'), ...log };
    this.v2LiquidityListeners.forEach((l) => l(event, full));
  }

  sync(reserve0: bigint, reserve1: bigint, log: Partial<SyncLog> = {}) {
    const full: SyncLog = {
      blockNumber: BLOCK + 1,
      transactionHash: '0xabc',
      logIndex: 0,
      ...log,
    };
    this.listeners.forEach((l) => l(reserve0, reserve1, full));
  }

  // Uniswap V3 pool, backed by the recorded mainnet state.
  readonly v3PoolAddress = UNISWAP_V3_USDC_WETH_POOL;
  readonly swapListeners = new Set<SwapListener>();
  readonly liquidityListeners = new Set<LiquidityChangeListener>();
  v3Tokens = { ...this.tokens };
  slot0: V3PriceState = V3_STATE;
  readonly words = new Map(
    Object.entries(V3.words).map(([w, v]) => [Number(w), BigInt(v)]),
  );
  readonly liquidityNet = new Map(
    Object.entries(V3.liquidityNet).map(([t, v]) => [Number(t), BigInt(v)]),
  );

  getV3PoolConfig = jest.fn(() =>
    Promise.resolve({ ...this.v3Tokens, fee: 500, tickSpacing: 10 }),
  );
  getSlot0 = jest.fn<Promise<V3PriceState>, [blockTag?: number]>(() =>
    Promise.resolve(this.slot0),
  );
  getTickBitmap = jest.fn((wordPos: number) =>
    Promise.resolve(this.words.get(wordPos) ?? 0n),
  );
  getTickLiquidityNet = jest.fn((tick: number) =>
    Promise.resolve(this.liquidityNet.get(tick) ?? 0n),
  );
  onSwap = jest.fn((listener: SwapListener) => {
    this.swapListeners.add(listener);
    return Promise.resolve();
  });
  offSwap = jest.fn((listener: SwapListener) => {
    this.swapListeners.delete(listener);
    return Promise.resolve();
  });
  onLiquidityChange = jest.fn((listener: LiquidityChangeListener) => {
    this.liquidityListeners.add(listener);
    return Promise.resolve();
  });
  offLiquidityChange = jest.fn((listener: LiquidityChangeListener) => {
    this.liquidityListeners.delete(listener);
    return Promise.resolve();
  });

  swap(state: Partial<V3PriceState & SwapAmounts>, log: Partial<PoolLog> = {}) {
    const full: PoolLog = {
      blockNumber: BLOCK + 1,
      transactionHash: '0xswap',
      logIndex: 0,
      ...log,
    };
    this.swapListeners.forEach((l) =>
      l({ ...V3_STATE, amount0: 0n, amount1: 0n, ...state }, full),
    );
  }

  burn(log: Partial<PoolLog> = {}) {
    const full = { ...poolLog('0xburn'), ...log };
    this.liquidityListeners.forEach((l) => l('Burn', full));
  }

  mint(log: Partial<PoolLog> = {}) {
    const full: PoolLog = {
      blockNumber: BLOCK + 1,
      transactionHash: '0xmint',
      logIndex: 0,
      ...log,
    };
    this.liquidityListeners.forEach((l) => l('Mint', full));
  }

  // Uniswap V4 pool via PoolManager + StateView, backed by the recorded state.
  readonly v4PoolManagerAddress = UNISWAP_V4_POOL_MANAGER;
  readonly v4StateViewAddress = UNISWAP_V4_STATE_VIEW;
  v4Pool: { key: PoolKey; id: string } = {
    key: UNISWAP_V4_ETH_USDC_POOL_KEY,
    id: V4.poolId,
  };
  stateViewManager: string = UNISWAP_V4_POOL_MANAGER;
  v4Slot0: V4PriceState = V4_STATE;
  readonly v4SwapListeners = new Set<V4SwapListener>();
  readonly v4ChangeListeners = new Set<V4PoolChangeListener>();
  readonly v4Words = new Map(
    Object.entries(V4.words).map(([w, v]) => [Number(w), BigInt(v)]),
  );
  readonly v4LiquidityNet = new Map(
    Object.entries(V4.liquidityNet).map(([t, v]) => [Number(t), BigInt(v)]),
  );

  getV4StateViewPoolManager = jest.fn(() =>
    Promise.resolve(this.stateViewManager),
  );
  getV4Slot0 = jest.fn<Promise<V4PriceState>, [blockTag?: number]>(() =>
    Promise.resolve(this.v4Slot0),
  );
  getV4TickBitmap = jest.fn((wordPos: number) =>
    Promise.resolve(this.v4Words.get(wordPos) ?? 0n),
  );
  getV4TickLiquidityNet = jest.fn((tick: number) =>
    Promise.resolve(this.v4LiquidityNet.get(tick) ?? 0n),
  );
  onV4Swap = jest.fn((listener: V4SwapListener) => {
    this.v4SwapListeners.add(listener);
    return Promise.resolve();
  });
  offV4Swap = jest.fn((listener: V4SwapListener) => {
    this.v4SwapListeners.delete(listener);
    return Promise.resolve();
  });
  onV4PoolChange = jest.fn((listener: V4PoolChangeListener) => {
    this.v4ChangeListeners.add(listener);
    return Promise.resolve();
  });
  offV4PoolChange = jest.fn((listener: V4PoolChangeListener) => {
    this.v4ChangeListeners.delete(listener);
    return Promise.resolve();
  });

  v4Swap(
    state: Partial<V3PriceState & SwapAmounts>,
    log: Partial<PoolLog> = {},
  ) {
    const full: PoolLog = {
      blockNumber: BLOCK + 1,
      transactionHash: '0xv4swap',
      logIndex: 0,
      ...log,
    };
    this.v4SwapListeners.forEach((l) =>
      l(
        { ...V4_STATE, amount0: 0n, amount1: 0n, swapFee: 625, ...state },
        full,
      ),
    );
  }

  v4Change(
    change: Parameters<V4PoolChangeListener>[0],
    log: Partial<PoolLog> = {},
  ) {
    const full: PoolLog = {
      blockNumber: BLOCK + 1,
      transactionHash: '0xv4change',
      logIndex: 0,
      ...log,
    };
    this.v4ChangeListeners.forEach((l) => l(change, full));
  }

  disconnect() {
    this.listeners.clear();
    this.v2SwapListeners.clear();
    this.v2LiquidityListeners.clear();
    this.swapListeners.clear();
    this.liquidityListeners.clear();
    this.v4SwapListeners.clear();
    this.v4ChangeListeners.clear();
    this.disconnectListeners.forEach((l) => l());
  }
}

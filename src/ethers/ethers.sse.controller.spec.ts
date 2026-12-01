import { Test } from '@nestjs/testing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { firstValueFrom, Subscription, take, toArray } from 'rxjs';
import {
  EthersSdkService,
  LiquidityChangeListener,
  PairReserves,
  PoolLog,
  SwapListener,
  SyncListener,
  SyncLog,
  V3PriceState,
  V4PoolChangeListener,
  V4PriceState,
  V4SwapListener,
} from '../etherssdk/ethers.sdk.service';
import { SpotPrice } from './dto/spot-price';
import { SWAP_GAS_UNITS, TICKET_SIZES } from './execution-quotes';
import {
  EthersService,
  spotPrice,
  UNISWAP_V2_USDC_WETH_PAIR,
  UNISWAP_V3_USDC_WETH_POOL,
  UNISWAP_V4_ETH_USDC_POOL_KEY,
  UNISWAP_V4_POOL_MANAGER,
  UNISWAP_V4_STATE_VIEW,
  USDC_WETH,
} from './ethers.service';
import EthersSseController, {
  SPOT_PRICE_RETRY_BASE_MS,
} from './ethers.sse.controller';
import { getSqrtRatioAtTick } from './uniswap-v3-math';
import { PoolKey, poolIdOf } from './uniswap-v4-math';

/** Recorded mainnet reserves (USDC 6 decimals, WETH 18) → 1667.135151 USDC per WETH. */
const R0 = 8305330471917n;
const R1 = 4981797943927775195160n;
/** Reserves for an arbitrary other price, 2000 USDC per WETH. */
const usdc = (n: number) => BigInt(n) * 10n ** 6n;
const weth = (n: number) => BigInt(n) * 10n ** 18n;

const BLOCK = 26531503;
const GAS_PRICE = 2n * 10n ** 9n; // 2 gwei

/** Recorded mainnet USDC/WETH 0.05% V3 pool (see uniswap-v3-math.spec.ts). */
const V3 = JSON.parse(
  readFileSync(
    join(__dirname, '__fixtures__', 'uniswap-v3-usdc-weth-pool.json'),
    'utf8',
  ),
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
const V3_STATE: V3PriceState = {
  sqrtPriceX96: BigInt(V3.state.sqrtPriceX96),
  tick: V3.state.tick,
  liquidity: BigInt(V3.state.liquidity),
};

/** Recorded mainnet ETH/USDC 0.05% V4 pool (see uniswap-v4-math.spec.ts). */
const V4 = JSON.parse(
  readFileSync(
    join(__dirname, '__fixtures__', 'uniswap-v4-eth-usdc-pool.json'),
    'utf8',
  ),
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
const V4_STATE: V4PriceState = {
  sqrtPriceX96: BigInt(V4.state.sqrtPriceX96),
  tick: V4.state.tick,
  liquidity: BigInt(V4.state.liquidity),
  protocolFee: V4.state.protocolFee,
  lpFee: V4.state.lpFee,
};

/**
 * In-memory stand-in for `EthersSdkService`: `sync()` plays a `Sync` log to
 * the registered listeners, `disconnect()` plays a closed socket.
 */
class FakeEthersSdk {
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

  swap(state: Partial<V3PriceState>, log: Partial<PoolLog> = {}) {
    const full: PoolLog = {
      blockNumber: BLOCK + 1,
      transactionHash: '0xswap',
      logIndex: 0,
      ...log,
    };
    this.swapListeners.forEach((l) => l({ ...V3_STATE, ...state }, full));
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

  v4Swap(state: Partial<V3PriceState>, log: Partial<PoolLog> = {}) {
    const full: PoolLog = {
      blockNumber: BLOCK + 1,
      transactionHash: '0xv4swap',
      logIndex: 0,
      ...log,
    };
    this.v4SwapListeners.forEach((l) =>
      l({ ...V4_STATE, swapFee: 625, ...state }, full),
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
    this.swapListeners.clear();
    this.liquidityListeners.clear();
    this.v4SwapListeners.clear();
    this.v4ChangeListeners.clear();
    this.disconnectListeners.forEach((l) => l());
  }
}

const idOf = (event: MessageEvent<SpotPrice>): number =>
  (event as unknown as { id: number }).id;

describe('spotPrice', () => {
  it('prices WETH in USDC from raw reserves, scaling by token decimals', () => {
    expect(spotPrice(R0, R1, USDC_WETH)).toBe('1667.135151');
    expect(spotPrice(usdc(2000), weth(1), USDC_WETH)).toBe('2000.000000');
  });

  it('rounds down and keeps the requested number of fractional digits', () => {
    // 1 USDC / 3 WETH = 0.333… USDC per WETH
    expect(spotPrice(usdc(1), weth(3), USDC_WETH)).toBe('0.333333');
    expect(spotPrice(usdc(1), weth(3), USDC_WETH, 2)).toBe('0.33');
    expect(spotPrice(usdc(2000), weth(1), USDC_WETH, 0)).toBe('2000');
  });

  it('can price token0 in token1 instead', () => {
    // 1 USDC in WETH at 2000 USDC/WETH
    expect(
      spotPrice(usdc(2000), weth(1), { ...USDC_WETH, base: 'token0' }, 8),
    ).toBe('0.00050000');
  });

  it('throws when the base reserve is empty', () => {
    expect(() => spotPrice(usdc(1), 0n, USDC_WETH)).toThrow(
      'Pair has no WETH liquidity',
    );
  });
});

describe('EthersSseController', () => {
  let controller: EthersSseController;
  let service: EthersService;
  let sdk: FakeEthersSdk;

  async function compile() {
    const moduleRef = await Test.createTestingModule({
      controllers: [EthersSseController],
      providers: [EthersService, { provide: EthersSdkService, useValue: sdk }],
    }).compile();
    await moduleRef.init();
    controller = moduleRef.get(EthersSseController);
    service = moduleRef.get(EthersService);
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    sdk = new FakeEthersSdk();
    await compile();
  });

  afterEach(() => jest.useRealTimers());

  it('starts with a getReserves snapshot pinned to the latest block', async () => {
    const event = await firstValueFrom(controller.ethUsdcPrice());

    expect(sdk.getReserves).toHaveBeenCalledWith(BLOCK);
    expect(idOf(event)).toBe(0);
    expect(event.data).toEqual({
      pair: UNISWAP_V2_USDC_WETH_PAIR,
      baseToken: 'WETH',
      quoteToken: 'USDC',
      price: '1667.135151',
      reserve0: R0.toString(),
      reserve1: R1.toString(),
      source: 'getReserves',
      blockNumber: BLOCK,
      transactionHash: null,
      logIndex: null,
      timestamp: expect.any(String) as string,
      lpFeeBps: 30,
      gas: {
        gasPriceWei: GAS_PRICE.toString(),
        gasUnits: Number(SWAP_GAS_UNITS),
        costWei: (GAS_PRICE * SWAP_GAS_UNITS).toString(),
        // 0.00026 ETH at 1667.135151
        cost: '0.433455',
      },
      quotes: expect.any(Array) as unknown[],
    });
    expect(event.data.quotes).toHaveLength(TICKET_SIZES.length * 2);
    expect(event.data.quotes[0]).toEqual({
      side: 'buy',
      notional: '10',
      tokenIn: 'USDC',
      amountIn: '10.000000',
      tokenOut: 'WETH',
      amountOut: '0.005980311806399071',
      executionPrice: '1672.153614',
      // 1672.153614 - 1667.135151 spot
      spotDelta: '5.018462',
      lpFee: '0.030000',
      // $10 against $8.3M of USDC barely moves the curve
      priceImpactBps: '0.01',
      slippageBps: '30.10',
      allInPrice: '1744.633948',
      allInSlippageBps: '464.86',
      // 10 USDC + 0.433455 of gas
      allInAmount: '10.433455',
    });
  });

  it("reads the gas price once per block and reuses it for the block's other Sync logs", async () => {
    const events = firstValueFrom(
      controller.ethUsdcPrice().pipe(take(4), toArray()),
    );
    await jest.advanceTimersByTimeAsync(0);

    sdk.getGasPrice.mockResolvedValue(3n * 10n ** 9n);
    sdk.sync(usdc(2000), weth(1), { blockNumber: BLOCK + 1, logIndex: 0 });
    sdk.sync(usdc(2001), weth(1), { blockNumber: BLOCK + 1, logIndex: 1 });
    sdk.getGasPrice.mockResolvedValue(4n * 10n ** 9n);
    sdk.sync(usdc(2002), weth(1), { blockNumber: BLOCK + 2 });

    const gas = (await events).map((e) => e.data.gas.gasPriceWei);
    expect(gas).toEqual([
      '2000000000',
      '3000000000',
      '3000000000',
      '4000000000',
    ]);
    expect(sdk.getGasPrice).toHaveBeenCalledTimes(3);
  });

  it('keeps the last gas price when a read fails', async () => {
    const events = firstValueFrom(
      controller.ethUsdcPrice().pipe(take(2), toArray()),
    );
    await jest.advanceTimersByTimeAsync(0);

    sdk.getGasPrice.mockRejectedValueOnce(new Error('rate limited'));
    sdk.sync(usdc(2000), weth(1), { blockNumber: BLOCK + 1 });

    const [, sync] = await events;
    expect(sync.data.price).toBe('2000.000000');
    expect(sync.data.gas.gasPriceWei).toBe(GAS_PRICE.toString());
  });

  it('skips a Sync log it cannot quote and keeps streaming in order', async () => {
    // No gas price known yet: the snapshot is still in flight.
    let releaseSnapshot!: () => void;
    sdk.getReserves.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSnapshot = () =>
            resolve({ reserve0: R0, reserve1: R1, blockTimestampLast: 0 });
        }),
    );
    sdk.getGasPrice.mockRejectedValueOnce(new Error('rate limited'));
    const events = firstValueFrom(
      controller.ethUsdcPrice().pipe(take(2), toArray()),
    );
    await jest.advanceTimersByTimeAsync(0);

    sdk.sync(usdc(1000), weth(1), { blockNumber: BLOCK + 1 }); // can't quote: skipped
    sdk.sync(usdc(2000), weth(1), { blockNumber: BLOCK + 2 });
    sdk.sync(usdc(2001), weth(1), { blockNumber: BLOCK + 3 });
    releaseSnapshot(); // older than the Syncs: dropped

    expect((await events).map(({ data }) => data.price)).toEqual([
      '2000.000000',
      '2001.000000',
    ]);
  });

  it('retries the snapshot when its gas price cannot be read', async () => {
    sdk.getGasPrice.mockRejectedValueOnce(new Error('rate limited'));
    const event = firstValueFrom(controller.ethUsdcPrice());

    await jest.advanceTimersByTimeAsync(SPOT_PRICE_RETRY_BASE_MS);

    expect((await event).data.gas.gasPriceWei).toBe(GAS_PRICE.toString());
    expect(sdk.getReserves).toHaveBeenCalledTimes(2);
  });

  it('subscribes to Sync before taking the snapshot, so no update falls between them', async () => {
    await firstValueFrom(controller.ethUsdcPrice());

    expect(sdk.onSync.mock.invocationCallOrder[0]).toBeLessThan(
      sdk.getBlockNumber.mock.invocationCallOrder[0],
    );
  });

  it('pushes a SpotPrice for each Sync log, skipping unchanged reserves', async () => {
    const events = firstValueFrom(
      controller.ethUsdcPrice().pipe(take(3), toArray()),
    );
    await jest.advanceTimersByTimeAsync(0);

    sdk.sync(usdc(2000), weth(1), {
      blockNumber: BLOCK + 1,
      transactionHash: '0x01',
    });
    sdk.sync(usdc(2000), weth(1), { blockNumber: BLOCK + 2 }); // same reserves -> skipped
    sdk.sync(usdc(2001), weth(1), { blockNumber: BLOCK + 3, logIndex: 7 });

    const [snapshot, first, second] = await events;
    expect(snapshot.data.source).toBe('getReserves');
    expect(first.data).toMatchObject({
      source: 'Sync',
      price: '2000.000000',
      reserve0: usdc(2000).toString(),
      reserve1: weth(1).toString(),
      blockNumber: BLOCK + 1,
      transactionHash: '0x01',
      logIndex: 0,
    });
    expect([idOf(second), second.data.price, second.data.logIndex]).toEqual([
      2,
      '2001.000000',
      7,
    ]);
  });

  it('pushes a liquidity change at the same price, since it moves the quotes', async () => {
    const events = firstValueFrom(
      controller.ethUsdcPrice().pipe(take(3), toArray()),
    );
    await jest.advanceTimersByTimeAsync(0);

    sdk.sync(usdc(2000), weth(1), { blockNumber: BLOCK + 1 });
    sdk.sync(usdc(4000), weth(2), { blockNumber: BLOCK + 2 }); // 2x depth

    const [, shallow, deep] = await events;
    expect(deep.data.price).toBe(shallow.data.price);
    const buy1000 = (e: typeof deep) =>
      Number(
        e.data.quotes.find((q) => q.side === 'buy' && q.notional === '1000')!
          .slippageBps,
      );
    expect(buy1000(deep)).toBeLessThan(buy1000(shallow));
  });

  it('drops Sync logs at or before the snapshot block, so the price never rolls back', async () => {
    let releaseSnapshot!: () => void;
    sdk.getReserves.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseSnapshot = () =>
            resolve({ reserve0: R0, reserve1: R1, blockTimestampLast: 0 });
        }),
    );
    const events = firstValueFrom(
      controller.ethUsdcPrice().pipe(take(2), toArray()),
    );
    await jest.advanceTimersByTimeAsync(0);

    // A newer Sync arrives while the snapshot (block BLOCK) is in flight…
    sdk.sync(usdc(2000), weth(1), { blockNumber: BLOCK + 1 });
    // …so the late snapshot is older and dropped.
    releaseSnapshot();
    await jest.advanceTimersByTimeAsync(0);
    // A log from the snapshot's own block is already included in it.
    sdk.sync(usdc(1000), weth(1), { blockNumber: BLOCK, logIndex: 3 });
    // Logs in the same block are ordered by log index.
    sdk.sync(usdc(2002), weth(1), { blockNumber: BLOCK + 1, logIndex: 1 });

    expect((await events).map(({ data }) => data.price)).toEqual([
      '2000.000000',
      '2002.000000',
    ]);
  });

  it('skips a Sync log it cannot price and keeps streaming', async () => {
    const events = firstValueFrom(
      controller.ethUsdcPrice().pipe(take(2), toArray()),
    );
    await jest.advanceTimersByTimeAsync(0);

    sdk.sync(usdc(1), 0n, { blockNumber: BLOCK + 1 }); // no WETH liquidity
    sdk.sync(usdc(2000), weth(1), { blockNumber: BLOCK + 2 });

    expect((await events).map(({ data }) => data.price)).toEqual([
      '1667.135151',
      '2000.000000',
    ]);
  });

  it('shares one Sync subscription between clients and replays the latest price to late joiners', async () => {
    const seen: string[] = [];
    const first = controller
      .ethUsdcPrice()
      .subscribe(({ data }) => seen.push(data.price));
    await jest.advanceTimersByTimeAsync(0);
    sdk.sync(usdc(2000), weth(1));
    await jest.advanceTimersByTimeAsync(0); // quotes are added asynchronously

    const late = await firstValueFrom(controller.ethUsdcPrice());

    expect(late.data.price).toBe('2000.000000');
    expect(seen).toEqual(['1667.135151', '2000.000000']);
    expect(sdk.onSync).toHaveBeenCalledTimes(1);
    expect(sdk.getReserves).toHaveBeenCalledTimes(1);
    first.unsubscribe();
  });

  it('removes its Sync listener once the last client disconnects', async () => {
    const a = controller.ethUsdcPrice().subscribe();
    const b = controller.ethUsdcPrice().subscribe();
    await jest.advanceTimersByTimeAsync(0);
    expect(sdk.listeners.size).toBe(1);

    a.unsubscribe();
    expect(sdk.offSync).not.toHaveBeenCalled();
    b.unsubscribe();
    expect(sdk.offSync).toHaveBeenCalledTimes(1);
    expect(sdk.listeners.size).toBe(0);
    expect(sdk.disconnectListeners.size).toBe(0);
  });

  it('resubscribes after a disconnect, with a fresh snapshot that fills the gap', async () => {
    const events: SpotPrice[] = [];
    const sub: Subscription = controller
      .ethUsdcPrice()
      .subscribe(({ data }) => events.push(data));
    await jest.advanceTimersByTimeAsync(0);

    sdk.disconnect();
    // Missed while disconnected: the pair moved to 2000.
    sdk.getBlockNumber.mockResolvedValue(BLOCK + 5);
    sdk.getReserves.mockResolvedValue({
      reserve0: usdc(2000),
      reserve1: weth(1),
      blockTimestampLast: 0,
    });
    await jest.advanceTimersByTimeAsync(SPOT_PRICE_RETRY_BASE_MS - 1);
    expect(sdk.onSync).toHaveBeenCalledTimes(1); // still waiting

    await jest.advanceTimersByTimeAsync(1);
    sdk.sync(usdc(2100), weth(1), { blockNumber: BLOCK + 6 });
    await jest.advanceTimersByTimeAsync(0);

    expect(sdk.onSync).toHaveBeenCalledTimes(2);
    expect(events.map((e) => [e.source, e.price])).toEqual([
      ['getReserves', '1667.135151'],
      ['getReserves', '2000.000000'],
      ['Sync', '2100.000000'],
    ]);
    sub.unsubscribe();
  });

  it('does not repeat the price when the snapshot after a reconnect is unchanged', async () => {
    const events: SpotPrice[] = [];
    const sub = controller
      .ethUsdcPrice()
      .subscribe(({ data }) => events.push(data));
    await jest.advanceTimersByTimeAsync(0);

    sdk.disconnect();
    await jest.advanceTimersByTimeAsync(SPOT_PRICE_RETRY_BASE_MS);

    expect(sdk.getReserves).toHaveBeenCalledTimes(2);
    expect(events).toHaveLength(1);
    sub.unsubscribe();
  });

  it('retries a failed snapshot with exponential backoff', async () => {
    sdk.getReserves
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'));
    const event = firstValueFrom(controller.ethUsdcPrice());

    await jest.advanceTimersByTimeAsync(SPOT_PRICE_RETRY_BASE_MS); // 1st retry fails
    expect(sdk.getReserves).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(SPOT_PRICE_RETRY_BASE_MS * 2 - 1);
    expect(sdk.getReserves).toHaveBeenCalledTimes(2); // backing off
    await jest.advanceTimersByTimeAsync(1);

    expect((await event).data.price).toBe('1667.135151');
    expect(sdk.getReserves).toHaveBeenCalledTimes(3);
    // Each failed attempt dropped its listener before retrying, and so did
    // the final unsubscribe: none is left behind.
    expect(sdk.offSync).toHaveBeenCalledTimes(3);
    expect(sdk.listeners.size).toBe(0);
  });

  it('refuses to start against a pair that does not hold USDC/WETH', async () => {
    sdk.tokens = {
      ...sdk.tokens,
      token0: USDC_WETH.token1.address,
      token1: USDC_WETH.token0.address,
    };

    await expect(compile()).rejects.toThrow(
      `Pair ${UNISWAP_V2_USDC_WETH_PAIR} holds ${USDC_WETH.token1.address}/${USDC_WETH.token0.address}, expected USDC/WETH`,
    );
  });

  it('accepts token addresses in any letter case', async () => {
    sdk.tokens = {
      token0: USDC_WETH.token0.address.toLowerCase(),
      token1: USDC_WETH.token1.address.toLowerCase(),
    };
    await expect(compile()).resolves.toBeUndefined();
    expect(service.pair).toBe(USDC_WETH);
  });

  describe('Uniswap V3', () => {
    /** The tick whose range holds `sqrtPriceX96`, searched from the recorded tick. */
    const tickAt = (sqrtPriceX96: bigint) => {
      let tick = V3_STATE.tick;
      while (getSqrtRatioAtTick(tick) > sqrtPriceX96) tick--;
      while (getSqrtRatioAtTick(tick + 1) <= sqrtPriceX96) tick++;
      return tick;
    };
    /** The pool after the recorded $10 USDC → WETH swap: same tick, lower price. */
    const AFTER_10_BUY = BigInt(V3.quotes[0].sqrtPriceX96After);
    /** After the recorded $250k WETH → USDC swap, which crosses initialized ticks. */
    const AFTER_BIG_SELL = BigInt(
      V3.quotes[V3.quotes.length - 1].sqrtPriceX96After,
    );

    it('hydrates from slot0 at the latest block: exact mid price, tick range and liquidity range', async () => {
      const { data } = await firstValueFrom(controller.ethUsdcV3Price());

      expect(sdk.getSlot0).toHaveBeenCalledWith(BLOCK);
      expect(data).toMatchObject({
        pool: UNISWAP_V3_USDC_WETH_POOL,
        baseToken: 'WETH',
        quoteToken: 'USDC',
        feePips: 500,
        tickSpacing: 10,
        sqrtPriceX96: V3.state.sqrtPriceX96,
        tick: 202193,
        liquidity: V3.state.liquidity,
        // The tick-spacing bucket, and the nearest initialized ticks around
        // the price (here the same: both bounding ticks are initialized).
        tickRange: { tickLower: 202190, tickUpper: 202200 },
        liquidityRange: { tickLower: 202190, tickUpper: 202200 },
        source: 'slot0',
        blockNumber: BLOCK,
        transactionHash: null,
        logIndex: null,
        lpFeeBps: 5,
      });
      // price = 2^192 / sqrtPriceX96² · 10^(18-6)
      const float = (2 ** 192 / Number(V3_STATE.sqrtPriceX96) ** 2) * 1e12;
      expect(Number(data.price) / float).toBeCloseTo(1, 9);
      // A higher tick is a lower ETH price: the price sits inside its range.
      const { priceLow, priceHigh } = data.tickRange;
      expect(Number(priceLow)).toBeLessThan(Number(data.price));
      expect(Number(data.price)).toBeLessThan(Number(priceHigh));
    });

    it('quotes each ticket size with the same output as mainnet QuoterV2', async () => {
      const { data } = await firstValueFrom(controller.ethUsdcV3Price());

      expect(data.quotes.map((q) => `${q.side}:${q.notional}`)).toEqual(
        TICKET_SIZES.flatMap((n) => [`buy:${n}`, `sell:${n}`]),
      );
      // Recorded: QuoterV2 gives 0.006032366900282378 WETH for 10 USDC.
      expect(data.quotes[0]).toMatchObject({
        side: 'buy',
        amountIn: '10.000000',
        amountOut: '0.006032366900282378',
        // 0.05% of 10 USDC
        lpFee: '0.005000',
        ticksCrossed: 0,
      });
      for (const q of data.quotes) {
        // Fee 5 bps + price impact ≥ 0
        expect(Number(q.slippageBps)).toBeGreaterThanOrEqual(5);
        expect(Number(q.priceImpactBps)).toBeGreaterThanOrEqual(0);
        expect(Number(q.allInSlippageBps)).toBeGreaterThan(
          Number(q.slippageBps),
        );
        expect(Math.sign(Number(q.spotDelta))).toBe(q.side === 'buy' ? 1 : -1);
      }
    });

    it('subscribes to Swap, Mint and Burn before reading slot0', async () => {
      await firstValueFrom(controller.ethUsdcV3Price());

      expect(sdk.onSwap.mock.invocationCallOrder[0]).toBeLessThan(
        sdk.getSlot0.mock.invocationCallOrder[0],
      );
      expect(sdk.onLiquidityChange.mock.invocationCallOrder[0]).toBeLessThan(
        sdk.getSlot0.mock.invocationCallOrder[0],
      );
    });

    it('pushes the state from each Swap log, and drops anything not newer on chain', async () => {
      const events = firstValueFrom(
        controller.ethUsdcV3Price().pipe(take(3), toArray()),
      );
      await jest.advanceTimersByTimeAsync(0);

      sdk.swap(
        { sqrtPriceX96: AFTER_10_BUY },
        { blockNumber: BLOCK + 1, transactionHash: '0x01' },
      );
      // At or before the snapshot block: already included in it.
      sdk.swap({ sqrtPriceX96: AFTER_BIG_SELL }, { blockNumber: BLOCK });
      sdk.swap(
        { sqrtPriceX96: AFTER_BIG_SELL, tick: tickAt(AFTER_BIG_SELL) },
        { blockNumber: BLOCK + 2, logIndex: 4 },
      );

      const [, first, second] = await events;
      expect(first.data).toMatchObject({
        source: 'Swap',
        sqrtPriceX96: AFTER_10_BUY.toString(),
        tick: V3_STATE.tick,
        blockNumber: BLOCK + 1,
        transactionHash: '0x01',
        logIndex: 0,
      });
      expect(Number(first.data.price)).toBeGreaterThan(0);
      expect(second.data).toMatchObject({
        sqrtPriceX96: AFTER_BIG_SELL.toString(),
        tick: tickAt(AFTER_BIG_SELL),
        logIndex: 4,
      });
      // The sell raised token1/token0 into a higher tick range: ETH got cheaper.
      expect(second.data.tickRange.tickLower).toBeGreaterThan(202190);
      expect(Number(second.data.price)).toBeLessThan(Number(first.data.price));
    });

    it('reads tick state once and reuses it across Swaps', async () => {
      const events = firstValueFrom(
        controller.ethUsdcV3Price().pipe(take(2), toArray()),
      );
      await jest.advanceTimersByTimeAsync(0);
      const reads =
        sdk.getTickBitmap.mock.calls.length +
        sdk.getTickLiquidityNet.mock.calls.length;
      expect(reads).toBeGreaterThan(0);

      sdk.swap({ sqrtPriceX96: AFTER_10_BUY });
      await events;

      expect(
        sdk.getTickBitmap.mock.calls.length +
          sdk.getTickLiquidityNet.mock.calls.length,
      ).toBe(reads);
    });

    it('re-reads slot0 and the tick state at the block of a Mint', async () => {
      const events = firstValueFrom(
        controller.ethUsdcV3Price().pipe(take(2), toArray()),
      );
      await jest.advanceTimersByTimeAsync(0);
      const bitmapReads = sdk.getTickBitmap.mock.calls.length;

      // Liquidity added in range: no Swap reports it.
      sdk.slot0 = { ...V3_STATE, liquidity: V3_STATE.liquidity * 2n };
      sdk.mint({ blockNumber: BLOCK + 3, transactionHash: '0xmint' });

      const [, minted] = await events;
      expect(sdk.getSlot0).toHaveBeenLastCalledWith(BLOCK + 3);
      expect(minted.data).toMatchObject({
        source: 'Mint',
        blockNumber: BLOCK + 3,
        transactionHash: '0xmint',
        logIndex: null,
        liquidity: (V3_STATE.liquidity * 2n).toString(),
      });
      expect(sdk.getTickBitmap.mock.calls.length).toBeGreaterThan(bitmapReads);
    });

    it('skips a Swap it cannot quote and keeps streaming', async () => {
      const events = firstValueFrom(
        controller.ethUsdcV3Price().pipe(take(2), toArray()),
      );
      await jest.advanceTimersByTimeAsync(0);

      sdk.swap({ liquidity: 0n }, { blockNumber: BLOCK + 1 });
      sdk.swap({ sqrtPriceX96: AFTER_10_BUY }, { blockNumber: BLOCK + 2 });

      const [snapshot, next] = await events;
      expect(snapshot.data.source).toBe('slot0');
      expect(next.data.blockNumber).toBe(BLOCK + 2);
    });

    it('shares one subscription and removes its listeners once the last client leaves', async () => {
      const a = controller.ethUsdcV3Price().subscribe();
      const b = controller.ethUsdcV3Price().subscribe();
      await jest.advanceTimersByTimeAsync(0);
      expect(sdk.onSwap).toHaveBeenCalledTimes(1);
      expect(sdk.swapListeners.size).toBe(1);

      a.unsubscribe();
      b.unsubscribe();
      await jest.advanceTimersByTimeAsync(0);
      expect(sdk.swapListeners.size).toBe(0);
      expect(sdk.liquidityListeners.size).toBe(0);
    });

    it('resubscribes after a disconnect with a fresh slot0 read', async () => {
      const events: string[] = [];
      const sub = controller
        .ethUsdcV3Price()
        .subscribe(({ data }) =>
          events.push(`${data.source}:${data.sqrtPriceX96}`),
        );
      await jest.advanceTimersByTimeAsync(0);

      sdk.disconnect();
      sdk.slot0 = { ...V3_STATE, sqrtPriceX96: AFTER_10_BUY };
      await jest.advanceTimersByTimeAsync(SPOT_PRICE_RETRY_BASE_MS);

      expect(sdk.onSwap).toHaveBeenCalledTimes(2);
      expect(events).toEqual([
        `slot0:${V3_STATE.sqrtPriceX96}`,
        `slot0:${AFTER_10_BUY}`,
      ]);
      sub.unsubscribe();
    });

    it('refuses to start against a V3 pool that does not hold USDC/WETH', async () => {
      sdk.v3Tokens = {
        token0: USDC_WETH.token1.address,
        token1: USDC_WETH.token0.address,
      };
      await expect(compile()).rejects.toThrow(
        `V3 pool ${UNISWAP_V3_USDC_WETH_POOL} holds ${USDC_WETH.token1.address}/${USDC_WETH.token0.address}, expected USDC/WETH`,
      );
    });
  });
  describe('Uniswap V4', () => {
    /** The tick whose range holds `sqrtPriceX96`, searched from the recorded tick. */
    const tickAt = (sqrtPriceX96: bigint) => {
      let tick = V4_STATE.tick;
      while (getSqrtRatioAtTick(tick) > sqrtPriceX96) tick--;
      while (getSqrtRatioAtTick(tick + 1) <= sqrtPriceX96) tick++;
      return tick;
    };
    /** A slightly higher price, in the same tick: ETH got a bit dearer. */
    const UP = V4_STATE.sqrtPriceX96 + V4_STATE.sqrtPriceX96 / 1_000_000n;
    /** 1% higher (≈ 2% in price), several ticks up. */
    const UP_1PCT = (V4_STATE.sqrtPriceX96 * 101n) / 100n;

    it('hydrates from StateView at the latest block: PoolId, fees, exact mid and ranges', async () => {
      const { data } = await firstValueFrom(controller.ethUsdcV4Price());

      expect(sdk.getV4Slot0).toHaveBeenCalledWith(BLOCK);
      expect(data).toMatchObject({
        poolManager: UNISWAP_V4_POOL_MANAGER,
        stateView: UNISWAP_V4_STATE_VIEW,
        poolId: V4.poolId,
        poolKey: UNISWAP_V4_ETH_USDC_POOL_KEY,
        baseToken: 'ETH',
        quoteToken: 'USDC',
        tickSpacing: 10,
        lpFeePips: 500,
        protocolFeePips: { buy: 125, sell: 125 },
        swapFeePips: { buy: 625, sell: 625 },
        sqrtPriceX96: V4.state.sqrtPriceX96,
        tick: V4.state.tick,
        liquidity: V4.state.liquidity,
        source: 'StateView',
        blockNumber: BLOCK,
        transactionHash: null,
        logIndex: null,
        lpFeeBps: 5,
      });
      // ETH is currency0: price = sqrtPriceX96² / 2^192 · 10^(18-6)
      const float = (Number(V4_STATE.sqrtPriceX96) ** 2 / 2 ** 192) * 1e12;
      expect(Number(data.price) / float).toBeCloseTo(1, 9);
      // A higher tick is a higher ETH price: priceLow is at tickLower.
      const { tickRange, liquidityRange } = data;
      expect(tickRange.tickLower).toBeLessThanOrEqual(data.tick);
      expect(tickRange.tickUpper).toBe(tickRange.tickLower + 10);
      expect(Number(tickRange.priceLow)).toBeLessThan(Number(data.price));
      expect(Number(data.price)).toBeLessThan(Number(tickRange.priceHigh));
      expect(liquidityRange).not.toBeNull();
      expect(liquidityRange!.tickLower).toBeLessThanOrEqual(
        tickRange.tickLower,
      );
    });

    it('quotes each ticket size with the same output as mainnet V4Quoter, protocol fee split out', async () => {
      const { data } = await firstValueFrom(controller.ethUsdcV4Price());

      expect(data.quotes.map((q) => `${q.side}:${q.notional}`)).toEqual(
        TICKET_SIZES.flatMap((n) => [`buy:${n}`, `sell:${n}`]),
      );
      // Recorded: V4Quoter gives 0.005892130044895591 ETH for 10 USDC.
      const recorded = V4.quotes.find(
        (q) => !q.zeroForOne && q.amountIn === '10000000',
      )!;
      expect(recorded.amountOut).toBe('5892130044895591');
      expect(data.quotes[0]).toMatchObject({
        side: 'buy',
        tokenIn: 'USDC',
        amountIn: '10.000000',
        tokenOut: 'ETH',
        amountOut: '0.005892130044895591',
        // 0.05% LP + 0.0125% protocol of 10 USDC
        lpFee: '0.005000',
        protocolFee: '0.001250',
        ticksCrossed: 0,
      });
      for (const q of data.quotes) {
        // Swap fee 6.25 bps + price impact ≥ 0
        expect(Number(q.slippageBps)).toBeGreaterThanOrEqual(6.25);
        expect(Number(q.priceImpactBps)).toBeGreaterThanOrEqual(0);
        expect(Number(q.allInSlippageBps)).toBeGreaterThan(
          Number(q.slippageBps),
        );
        expect(Math.sign(Number(q.spotDelta))).toBe(q.side === 'buy' ? 1 : -1);
      }
    });

    it('subscribes to the PoolManager events before reading StateView', async () => {
      await firstValueFrom(controller.ethUsdcV4Price());

      // getV4Slot0's first call is the start-up check; the second, the stream's.
      expect(sdk.onV4Swap.mock.invocationCallOrder[0]).toBeLessThan(
        sdk.getV4Slot0.mock.invocationCallOrder[1],
      );
      expect(sdk.onV4PoolChange.mock.invocationCallOrder[0]).toBeLessThan(
        sdk.getV4Slot0.mock.invocationCallOrder[1],
      );
    });

    it('pushes the state from each Swap log with the last fees read, dropping anything not newer', async () => {
      const events = firstValueFrom(
        controller.ethUsdcV4Price().pipe(take(3), toArray()),
      );
      await jest.advanceTimersByTimeAsync(0);

      sdk.v4Swap({ sqrtPriceX96: UP }, { transactionHash: '0x01' });
      sdk.v4Swap({ sqrtPriceX96: UP_1PCT }, { blockNumber: BLOCK });
      sdk.v4Swap(
        { sqrtPriceX96: UP_1PCT, tick: tickAt(UP_1PCT) },
        { blockNumber: BLOCK + 2, logIndex: 7 },
      );

      const [, first, second] = await events;
      expect(first.data).toMatchObject({
        source: 'Swap',
        sqrtPriceX96: UP.toString(),
        blockNumber: BLOCK + 1,
        transactionHash: '0x01',
        swapFeePips: { buy: 625, sell: 625 },
      });
      expect(second.data).toMatchObject({
        tick: tickAt(UP_1PCT),
        logIndex: 7,
      });
      // Up the ticks is up in ETH price.
      expect(second.data.tick).toBeGreaterThan(first.data.tick);
      expect(Number(second.data.price)).toBeGreaterThan(
        Number(first.data.price),
      );
    });

    it('ignores a ModifyLiquidity that only collects fees', async () => {
      const events: string[] = [];
      const sub = controller
        .ethUsdcV4Price()
        .subscribe(({ data }) => events.push(data.source));
      await jest.advanceTimersByTimeAsync(0);
      const reads = sdk.getV4Slot0.mock.calls.length;

      sdk.v4Change({ event: 'ModifyLiquidity', liquidityDelta: 0n });
      await jest.advanceTimersByTimeAsync(0);

      expect(sdk.getV4Slot0).toHaveBeenCalledTimes(reads);
      expect(events).toEqual(['StateView']);
      sub.unsubscribe();
    });

    it('re-reads StateView and the tick state at the block of a ModifyLiquidity', async () => {
      const events = firstValueFrom(
        controller.ethUsdcV4Price().pipe(take(2), toArray()),
      );
      await jest.advanceTimersByTimeAsync(0);
      const bitmapReads = sdk.getV4TickBitmap.mock.calls.length;

      sdk.v4Slot0 = { ...V4_STATE, liquidity: V4_STATE.liquidity * 2n };
      sdk.v4Change(
        { event: 'ModifyLiquidity', liquidityDelta: 10n ** 15n },
        { blockNumber: BLOCK + 3, transactionHash: '0xadd' },
      );

      const [, changed] = await events;
      expect(sdk.getV4Slot0).toHaveBeenLastCalledWith(BLOCK + 3);
      expect(changed.data).toMatchObject({
        source: 'ModifyLiquidity',
        blockNumber: BLOCK + 3,
        transactionHash: '0xadd',
        logIndex: null,
        liquidity: (V4_STATE.liquidity * 2n).toString(),
      });
      expect(sdk.getV4TickBitmap.mock.calls.length).toBeGreaterThan(
        bitmapReads,
      );
    });

    it('applies a new protocol fee to the quotes and to the Swaps after it', async () => {
      const events = firstValueFrom(
        controller.ethUsdcV4Price().pipe(take(3), toArray()),
      );
      await jest.advanceTimersByTimeAsync(0);

      // Protocol fee off for sells (zeroForOne), 0.05% for buys.
      const protocolFee = 500 << 12;
      sdk.v4Slot0 = { ...V4_STATE, protocolFee };
      sdk.v4Change(
        { event: 'ProtocolFeeUpdated', protocolFee },
        { blockNumber: BLOCK + 1 },
      );
      await jest.advanceTimersByTimeAsync(0);
      sdk.v4Swap({ sqrtPriceX96: UP }, { blockNumber: BLOCK + 2 });

      const [, updated, swapped] = await events;
      for (const { data } of [updated, swapped]) {
        expect(data).toMatchObject({
          protocolFeePips: { buy: 500, sell: 0 },
          swapFeePips: { buy: 1000 - 0, sell: 500 }, // 500 + 500 − ⌊0.25⌋
        });
        const sell = data.quotes.find((q) => q.side === 'sell')!;
        expect(sell.protocolFee).toBe('0.000000');
      }
      expect(updated.data.source).toBe('ProtocolFeeUpdated');
    });

    it('skips a Swap it cannot quote and keeps streaming', async () => {
      const events = firstValueFrom(
        controller.ethUsdcV4Price().pipe(take(2), toArray()),
      );
      await jest.advanceTimersByTimeAsync(0);

      sdk.v4Swap({ liquidity: 0n }, { blockNumber: BLOCK + 1 });
      sdk.v4Swap({ sqrtPriceX96: UP }, { blockNumber: BLOCK + 2 });

      const [snapshot, next] = await events;
      expect(snapshot.data.source).toBe('StateView');
      expect(next.data.blockNumber).toBe(BLOCK + 2);
    });

    it('shares one subscription, resubscribes after a disconnect, and cleans up', async () => {
      const events: string[] = [];
      const a = controller
        .ethUsdcV4Price()
        .subscribe(({ data }) => events.push(`${data.source}:${data.tick}`));
      const b = controller.ethUsdcV4Price().subscribe();
      await jest.advanceTimersByTimeAsync(0);
      expect(sdk.onV4Swap).toHaveBeenCalledTimes(1);

      sdk.disconnect();
      sdk.v4Slot0 = {
        ...V4_STATE,
        sqrtPriceX96: UP_1PCT,
        tick: tickAt(UP_1PCT),
      };
      await jest.advanceTimersByTimeAsync(SPOT_PRICE_RETRY_BASE_MS);
      expect(sdk.onV4Swap).toHaveBeenCalledTimes(2);
      expect(events).toEqual([
        `StateView:${V4_STATE.tick}`,
        `StateView:${tickAt(UP_1PCT)}`,
      ]);

      a.unsubscribe();
      b.unsubscribe();
      await jest.advanceTimersByTimeAsync(0);
      expect(sdk.v4SwapListeners.size).toBe(0);
      expect(sdk.v4ChangeListeners.size).toBe(0);
    });

    describe('refuses to start', () => {
      const withKey = (key: PoolKey) => ({ key, id: poolIdOf(key) });

      it('on a pool whose hook runs on swaps', async () => {
        // beforeSwap (bit 7) in the hook address
        const hooks = '0x0000000000000000000000000000000000000080';
        sdk.v4Pool = withKey({ ...UNISWAP_V4_ETH_USDC_POOL_KEY, hooks });
        await expect(compile()).rejects.toThrow(
          `its hook ${hooks} runs on swaps (beforeSwap)`,
        );
      });

      it('on a dynamic-fee pool', async () => {
        sdk.v4Pool = withKey({
          ...UNISWAP_V4_ETH_USDC_POOL_KEY,
          fee: 0x800000,
        });
        await expect(compile()).rejects.toThrow('dynamic LP fee');
      });

      it('on a PoolId that is not initialized (e.g. a wrong fee / tick spacing)', async () => {
        sdk.v4Slot0 = { ...V4_STATE, sqrtPriceX96: 0n, liquidity: 0n };
        await expect(compile()).rejects.toThrow(
          `V4 pool ${V4.poolId} is not initialized on PoolManager ${UNISWAP_V4_POOL_MANAGER}`,
        );
      });

      it('on a StateView of another PoolManager', async () => {
        sdk.stateViewManager = UNISWAP_V2_USDC_WETH_PAIR;
        await expect(compile()).rejects.toThrow(
          `reads PoolManager ${UNISWAP_V2_USDC_WETH_PAIR}`,
        );
      });

      it("on a PoolId that is not its key's hash", async () => {
        sdk.v4Pool = { ...sdk.v4Pool, id: `0x${'1'.repeat(64)}` };
        await expect(compile()).rejects.toThrow('is not the PoolId of its key');
      });
    });
  });
});

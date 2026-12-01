import { Test } from '@nestjs/testing';
import { firstValueFrom, Subscription, take, toArray } from 'rxjs';
import {
  EthersSdkService,
  PairReserves,
  SyncListener,
  SyncLog,
} from '../etherssdk/ethers.sdk.service';
import { SpotPrice } from './dto/spot-price';
import {
  EthersService,
  spotPrice,
  UNISWAP_V2_USDC_WETH_PAIR,
  USDC_WETH,
} from './ethers.service';
import EthersSseController, {
  SPOT_PRICE_RETRY_BASE_MS,
} from './ethers.sse.controller';

/** Recorded mainnet reserves (USDC 6 decimals, WETH 18) → 1667.135151 USDC per WETH. */
const R0 = 8305330471917n;
const R1 = 4981797943927775195160n;
/** Reserves for an arbitrary other price, 2000 USDC per WETH. */
const usdc = (n: number) => BigInt(n) * 10n ** 6n;
const weth = (n: number) => BigInt(n) * 10n ** 18n;

const BLOCK = 26531503;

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

  disconnect() {
    this.listeners.clear();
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
    });
  });

  it('subscribes to Sync before taking the snapshot, so no update falls between them', async () => {
    await firstValueFrom(controller.ethUsdcPrice());

    expect(sdk.onSync.mock.invocationCallOrder[0]).toBeLessThan(
      sdk.getBlockNumber.mock.invocationCallOrder[0],
    );
  });

  it('pushes a SpotPrice for each Sync log, skipping unchanged prices', async () => {
    const events = firstValueFrom(
      controller.ethUsdcPrice().pipe(take(3), toArray()),
    );
    await jest.advanceTimersByTimeAsync(0);

    sdk.sync(usdc(2000), weth(1), {
      blockNumber: BLOCK + 1,
      transactionHash: '0x01',
    });
    sdk.sync(usdc(4000), weth(2), { blockNumber: BLOCK + 2 }); // same price -> skipped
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
});

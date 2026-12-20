import { StartedWiremockContainer } from '@hellaweb3/wiremock-testcontainers-nodejs';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getAddress } from 'ethers';
import { firstValueFrom, Subscription } from 'rxjs';
import { App } from 'supertest/types';

import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { UniswapV4PriceUpdate } from '../src/ethers/dto/price-updates';
import {
  SPOT_PRICE_RETRY_BASE_MS,
  UNISWAP_V4_ETH_USDC_POOL_KEY,
} from '../src/ethers/ethers.service';
import EthersSseController from '../src/ethers/ethers.sse.controller';
import { SWAP_GAS_UNITS, TICKET_SIZES } from '../src/ethers/execution-quotes';
import { getSqrtRatioAtTick } from '../src/ethers/uniswap-v3-math';
import { poolIdOf } from '../src/ethers/uniswap-v4-math';
import {
  EthersSdkService,
  RECONNECT_BASE_DELAY_MS,
} from '../src/etherssdk/ethers.sdk.service';
import {
  startCoinbaseWiremock,
  useCoinbaseWiremock,
} from './support/coinbase-stubs';
import {
  deployMockPair,
  deployMockV3Pool,
  deployMockV4,
  EthersAnvil,
  initializeV4Pool,
  MockV4,
  RECORDED_V4,
  RECORDED_V4_BUY_10_USDC_OUT,
  startEthersAnvil,
  useEthersAnvil,
  v4ModifyLiquidity,
  v4SetProtocolFee,
  v4Swap,
} from './support/ethers-anvil';
import { readSseFrames } from './support/sse';
import { TcpProxy } from './support/tcp-proxy';

const SSE_PATH = '/ethers/sse/uniswap-v4/eth-usdc-price/';

/** Worst case from a dropped socket to a resubscribed stream, with margin. */
const RECOVERY_MS = (RECONNECT_BASE_DELAY_MS + SPOT_PRICE_RETRY_BASE_MS) * 3;

/** The mainnet ETH/USDC 0.05% pool's id: the app's default `PoolKey`. */
const POOL_ID =
  '0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27';

/** Same tick as recorded, slightly higher price. */
const NUDGED = {
  ...RECORDED_V4,
  sqrtPriceX96: RECORDED_V4.sqrtPriceX96 + 10n ** 18n,
};
/** Up past the next initialized tick (-201940): ETH dearer, in [-201940, -201930). */
const UP_ONE_RANGE = {
  sqrtPriceX96: getSqrtRatioAtTick(-201935),
  tick: -201935,
  liquidity: RECORDED_V4.liquidity,
};

/** Polls `check` until it returns true (real timers). */
async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = RECOVERY_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('Ethers Uniswap V4 spot price and execution quotes (e2e)', () => {
  let wiremock: StartedWiremockContainer;
  let anvil: EthersAnvil;
  let proxy: TcpProxy;
  const restoreEnv: (() => void)[] = [];

  // AppModule boots every feed: Coinbase gets WireMock, ethers gets anvil
  // through a proxy that can drop the WebSocket.
  beforeAll(async () => {
    [wiremock, anvil] = await Promise.all([
      startCoinbaseWiremock(),
      startEthersAnvil(),
    ]);
    proxy = await TcpProxy.start(anvil.wsUrl);
    restoreEnv.push(
      useCoinbaseWiremock(wiremock),
      useEthersAnvil(proxy.wsUrl, {
        pair: await deployMockPair(anvil),
        v3Pool: await deployMockV3Pool(anvil),
        v4: await deployMockV4(anvil),
      }),
    );
  }, 120_000);

  afterAll(async () => {
    restoreEnv.forEach((restore) => restore());
    await proxy?.close();
    await Promise.allSettled([wiremock?.stop(), anvil?.stop()]);
  });

  async function create(): Promise<INestApplication<App>> {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    const app = moduleFixture.createNestApplication<INestApplication<App>>();
    setupApp(app); // as main.ts: CORS and the WebSocket adapter
    return app;
  }

  /** Boots with `env` set, expects `init()` to fail with `message`, restores. */
  async function expectBootFailure(
    env: Record<string, string>,
    message: string,
  ) {
    const previous = Object.fromEntries(
      Object.keys(env).map((k) => [k, process.env[k]]),
    );
    Object.assign(process.env, env);
    const app = await create();
    try {
      await expect(app.init()).rejects.toThrow(message);
    } finally {
      // A failed init() skips the shutdown hooks; close() runs them, closing the socket.
      await app.close();
      for (const [k, v] of Object.entries(previous)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  describe('with the app booted', () => {
    let app: INestApplication<App>;
    let sse: EthersSseController;
    let sdk: EthersSdkService;
    let v4: MockV4;
    const held: Subscription[] = [];

    /** Subscribes to the stream for the rest of the test, collecting events. */
    function collect(): MessageEvent<UniswapV4PriceUpdate>[] {
      const events: MessageEvent<UniswapV4PriceUpdate>[] = [];
      held.push(sse.ethUsdcV4Price().subscribe((e) => events.push(e)));
      return events;
    }

    // A fresh PoolManager per test: liquidity and fee changes stick.
    beforeEach(async () => {
      v4 = await deployMockV4(anvil);
      process.env.ETHERS_V4_POOL_MANAGER_ADDRESS = v4.poolManager;
      process.env.ETHERS_V4_STATE_VIEW_ADDRESS = v4.stateView;
      app = await create();
      await app.init();
      sse = app.get(EthersSseController);
      sdk = app.get(EthersSdkService);
    });

    afterEach(async () => {
      held.splice(0).forEach((s) => s.unsubscribe());
      await app?.close();
      await wiremock.reset();
    });

    async function listenUrl(): Promise<string> {
      await app.listen(0);
      return `${await app.getUrl()}${SSE_PATH}`.replace('[::1]', '127.0.0.1');
    }

    it('boots against the PoolId of the default PoolKey, read through the StateView of its PoolManager', async () => {
      expect(sdk.v4Pool).toEqual({
        key: UNISWAP_V4_ETH_USDC_POOL_KEY,
        id: POOL_ID,
      });
      expect(v4.poolId).toBe(POOL_ID);
      expect(sdk.v4PoolManagerAddress).toBe(v4.poolManager);
      expect(getAddress(await sdk.getV4StateViewPoolManager())).toBe(
        getAddress(v4.poolManager),
      );
    });

    it('hydrates from StateView: exact mid, fees per direction, tick and liquidity ranges', async () => {
      const block = Number(await anvil.testClient.getBlockNumber());

      const event = await firstValueFrom(sse.ethUsdcV4Price());

      expect(event).toMatchObject({ type: 'message', id: 0, retry: 0 });
      // The PriceUpdate every feed shares; the venue's own DTO is `detail`.
      expect(event.data).toMatchObject({
        source: 'uniswap-v4',
        pair: 'ETH/USDC',
        baseToken: 'ETH',
        quoteToken: 'USDC',
        price: event.data.detail.price,
        blockNumber: block,
      });
      expect(event.data.detail).toMatchObject({
        poolManager: v4.poolManager,
        stateView: v4.stateView,
        poolId: POOL_ID,
        poolKey: UNISWAP_V4_ETH_USDC_POOL_KEY,
        baseToken: 'ETH',
        quoteToken: 'USDC',
        tickSpacing: 10,
        lpFeePips: 500,
        protocolFeePips: { buy: 125, sell: 125 },
        swapFeePips: { buy: 625, sell: 625 },
        sqrtPriceX96: RECORDED_V4.sqrtPriceX96.toString(),
        tick: RECORDED_V4.tick,
        liquidity: RECORDED_V4.liquidity.toString(),
        tickRange: { tickLower: -201960, tickUpper: -201950 },
        liquidityRange: { tickLower: -201960, tickUpper: -201940 },
        source: 'StateView',
        blockNumber: block,
        transactionHash: null,
        logIndex: null,
        lpFeeBps: 5,
      });
      // ETH is currency0: a higher tick is a higher price, so priceLow is at tickLower.
      const { price, liquidityRange } = event.data.detail;
      expect(Number(liquidityRange!.priceLow)).toBeLessThanOrEqual(
        Number(price),
      );
      expect(Number(price)).toBeLessThan(Number(liquidityRange!.priceHigh));
    });

    it('quotes each ticket size from tick state read through StateView, matching mainnet V4Quoter', async () => {
      const {
        data: { detail: data },
      } = await firstValueFrom(sse.ethUsdcV4Price());

      expect(BigInt(data.gas.gasPriceWei)).toBeGreaterThan(0n);
      expect(data.gas.gasUnits).toBe(Number(SWAP_GAS_UNITS));
      expect(data.quotes.map((q) => `${q.side}:${q.notional}`)).toEqual(
        TICKET_SIZES.flatMap((n) => [`buy:${n}`, `sell:${n}`]),
      );
      expect(data.quotes[0]).toMatchObject({
        side: 'buy',
        tokenIn: 'USDC',
        amountIn: '10.000000',
        tokenOut: 'ETH',
        amountOut: RECORDED_V4_BUY_10_USDC_OUT,
        lpFee: '0.005000',
        protocolFee: '0.001250',
        ticksCrossed: 0,
      });
      for (const q of data.quotes) {
        expect(Number(q.slippageBps)).toBeGreaterThanOrEqual(6.25);
        expect(Number(q.allInSlippageBps)).toBeGreaterThan(
          Number(q.slippageBps),
        );
      }
    });

    it("pushes this pool's Swaps from the PoolManager, not other pools'", async () => {
      const events = collect();
      await waitFor(() => events.length === 1);

      // Another pool in the same PoolManager (the 0.30% ETH/USDC pool).
      const otherId = poolIdOf({
        ...UNISWAP_V4_ETH_USDC_POOL_KEY,
        fee: 3000,
        tickSpacing: 60,
      }) as `0x${string}`;
      await initializeV4Pool(anvil, { ...v4, poolId: otherId }, 60);
      await v4Swap(anvil, v4, UP_ONE_RANGE, otherId);
      const receipt = await v4Swap(anvil, v4, NUDGED);
      await waitFor(() => events.length === 2);
      await v4Swap(anvil, v4, UP_ONE_RANGE);
      await waitFor(() => events.length === 3);

      expect(events[1].data.detail).toMatchObject({
        source: 'Swap',
        sqrtPriceX96: NUDGED.sqrtPriceX96.toString(),
        tick: RECORDED_V4.tick,
        blockNumber: Number(receipt.blockNumber),
        transactionHash: receipt.transactionHash,
        logIndex: 0,
        swapFeePips: { buy: 625, sell: 625 },
      });
      expect(events[2].data.detail).toMatchObject({
        tick: -201935,
        tickRange: { tickLower: -201940, tickUpper: -201930 },
        liquidityRange: { tickLower: -201940, tickUpper: -201930 },
      });
      // A higher tick is a dearer ETH.
      expect(Number(events[2].data.detail.price)).toBeGreaterThan(
        Number(events[1].data.detail.price),
      );
      expect(events.map((e) => e.data.detail.poolId)).toEqual([
        POOL_ID,
        POOL_ID,
        POOL_ID,
      ]);
    });

    it('re-reads StateView after a ModifyLiquidity in range, ignoring a fee collection', async () => {
      const events = collect();
      await waitFor(() => events.length === 1);

      // liquidityDelta 0: only collects fees, so nothing to re-read.
      await v4ModifyLiquidity(anvil, v4, -202000, -201900, 0n);
      const receipt = await v4ModifyLiquidity(
        anvil,
        v4,
        -202000,
        -201900,
        RECORDED_V4.liquidity,
      );
      await waitFor(() => events.length === 2);

      expect(events[1].data.detail).toMatchObject({
        source: 'ModifyLiquidity',
        blockNumber: Number(receipt.blockNumber),
        transactionHash: receipt.transactionHash,
        liquidity: (RECORDED_V4.liquidity * 2n).toString(),
        sqrtPriceX96: RECORDED_V4.sqrtPriceX96.toString(),
      });
      // Twice the liquidity: a $1000 buy moves the price about half as much.
      const impact = (e: MessageEvent<UniswapV4PriceUpdate>) =>
        Number(
          e.data.detail.quotes.find(
            (q) => q.side === 'buy' && q.notional === '1000',
          )!.priceImpactBps,
        );
      expect(impact(events[1])).toBeLessThan(impact(events[0]));
    });

    it('applies a ProtocolFeeUpdated to the fees and quotes', async () => {
      const events = collect();
      await waitFor(() => events.length === 1);

      // Protocol fee off: the swap fee is the LP fee alone.
      const receipt = await v4SetProtocolFee(anvil, v4, 0);
      await waitFor(() => events.length === 2);
      await v4Swap(anvil, v4, NUDGED);
      await waitFor(() => events.length === 3);

      expect(events[1].data.detail).toMatchObject({
        source: 'ProtocolFeeUpdated',
        transactionHash: receipt.transactionHash,
        protocolFeePips: { buy: 0, sell: 0 },
        swapFeePips: { buy: 500, sell: 500 },
      });
      expect(events[2].data.detail).toMatchObject({
        source: 'Swap',
        swapFeePips: { buy: 500, sell: 500 },
      });
      expect(events[2].data.detail.quotes[0]).toMatchObject({
        lpFee: '0.005000',
        protocolFee: '0.000000',
      });
    });

    it(`GET ${SSE_PATH} streams text/event-stream frames over HTTP`, async () => {
      const { contentType, frames } = await readSseFrames(await listenUrl(), 1);

      expect(contentType).toContain('text/event-stream');
      expect(frames[0].id).toBe('0');
      expect(
        (JSON.parse(frames[0].data) as UniswapV4PriceUpdate).detail,
      ).toMatchObject({
        poolId: POOL_ID,
        sqrtPriceX96: RECORDED_V4.sqrtPriceX96.toString(),
        source: 'StateView',
      });
    });

    it(
      'reconnects after the WebSocket drops, re-reads StateView, then pushes Swaps again',
      async () => {
        const events = collect();
        await waitFor(() => events.length === 1);

        proxy.dropConnections();
        await waitFor(() => sdk.rpcServerStatus === 'Not Connected');
        // Mined while the app is offline: no Swap reaches it.
        await v4Swap(anvil, v4, NUDGED);

        await waitFor(() => events.length === 2);
        expect(events[1].data.detail).toMatchObject({
          source: 'StateView',
          sqrtPriceX96: NUDGED.sqrtPriceX96.toString(),
        });

        // The fresh snapshot means the new subscription is live.
        await v4Swap(anvil, v4, UP_ONE_RANGE);
        await waitFor(() => events.length === 3);
        expect(events[2].data.detail).toMatchObject({
          source: 'Swap',
          tick: -201935,
        });
      },
      RECOVERY_MS * 3,
    );
  });

  it('refuses to boot on a PoolKey with no initialized pool behind it', async () => {
    // The 0.30% / spacing 60 pool exists on mainnet, but not in this PoolManager.
    const id = poolIdOf({
      ...UNISWAP_V4_ETH_USDC_POOL_KEY,
      fee: 3000,
      tickSpacing: 60,
    });
    await expectBootFailure(
      { ETHERS_V4_POOL_FEE: '3000', ETHERS_V4_POOL_TICK_SPACING: '60' },
      `V4 pool ${id} is not initialized`,
    );
  });

  it('refuses to boot on a pool whose hook can change swaps', async () => {
    // beforeSwap + beforeSwapReturnsDelta permission bits in the address.
    const hooks = '0x0000000000000000000000000000000000000088';
    await expectBootFailure(
      { ETHERS_V4_POOL_HOOKS: hooks },
      `runs on swaps (beforeSwap, beforeSwapReturnsDelta)`,
    );
  });
});

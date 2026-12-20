import { StartedWiremockContainer } from '@hellaweb3/wiremock-testcontainers-nodejs';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { firstValueFrom, Subscription } from 'rxjs';
import { App } from 'supertest/types';

import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { UniswapV3PriceUpdate } from '../src/ethers/dto/price-updates';
import {
  SPOT_PRICE_RETRY_BASE_MS,
  USDC_WETH,
} from '../src/ethers/ethers.service';
import EthersSseController from '../src/ethers/ethers.sse.controller';
import { SWAP_GAS_UNITS, TICKET_SIZES } from '../src/ethers/execution-quotes';
import { getSqrtRatioAtTick } from '../src/ethers/uniswap-v3-math';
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
  RECORDED_V3,
  RECORDED_V3_BUY_10_USDC_OUT,
  startEthersAnvil,
  useEthersAnvil,
  v3Mint,
  v3Swap,
} from './support/ethers-anvil';
import { readSseFrames } from './support/sse';
import { TcpProxy } from './support/tcp-proxy';

const SSE_PATH = '/ethers/sse/uniswap-v3/eth-usdc-price/';

/** Worst case from a dropped socket to a resubscribed stream, with margin. */
const RECOVERY_MS = (RECONNECT_BASE_DELAY_MS + SPOT_PRICE_RETRY_BASE_MS) * 3;

/** Same tick as recorded, slightly lower price (one tick is ~1e29 here). */
const NUDGED = {
  ...RECORDED_V3,
  sqrtPriceX96: RECORDED_V3.sqrtPriceX96 - 10n ** 20n,
};
/** Two initialized ticks up: ETH cheaper, in the [202210, 202220) range. */
const UP_TWO_RANGES = {
  sqrtPriceX96: getSqrtRatioAtTick(202215),
  tick: 202215,
  liquidity: RECORDED_V3.liquidity,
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

describe('Ethers Uniswap V3 spot price and execution quotes (e2e)', () => {
  let wiremock: StartedWiremockContainer;
  let anvil: EthersAnvil;
  let pair: `0x${string}`;
  let proxy: TcpProxy;
  const restoreEnv: (() => void)[] = [];

  // AppModule boots every feed: Coinbase gets WireMock, ethers gets anvil
  // through a proxy that can drop the WebSocket.
  beforeAll(async () => {
    [wiremock, anvil] = await Promise.all([
      startCoinbaseWiremock(),
      startEthersAnvil(),
    ]);
    pair = await deployMockPair(anvil);
    proxy = await TcpProxy.start(anvil.wsUrl);
    restoreEnv.push(
      useCoinbaseWiremock(wiremock),
      useEthersAnvil(proxy.wsUrl, {
        pair,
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

  describe('with the app booted', () => {
    let app: INestApplication<App>;
    let sse: EthersSseController;
    let sdk: EthersSdkService;
    let pool: `0x${string}`;
    const held: Subscription[] = [];

    /** Subscribes to the stream for the rest of the test, collecting events. */
    function collect(): MessageEvent<UniswapV3PriceUpdate>[] {
      const events: MessageEvent<UniswapV3PriceUpdate>[] = [];
      held.push(sse.ethUsdcV3Price().subscribe((e) => events.push(e)));
      return events;
    }

    // A fresh pool per test: mints change its ticks for good.
    beforeEach(async () => {
      pool = await deployMockV3Pool(anvil);
      process.env.ETHERS_V3_POOL_ADDRESS = pool;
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

    it('boots against the V3 pool it was given and reads its fee tier and tick spacing', async () => {
      expect(sdk.v3PoolAddress).toBe(pool);
      expect(await sdk.getV3PoolConfig()).toEqual({
        token0: USDC_WETH.token0.address,
        token1: USDC_WETH.token1.address,
        fee: 500,
        tickSpacing: 10,
      });
    });

    it('hydrates from slot0: exact mid price, tick range and liquidity range', async () => {
      const block = Number(await anvil.testClient.getBlockNumber());

      const event = await firstValueFrom(sse.ethUsdcV3Price());

      expect(event).toMatchObject({ type: 'message', id: 0, retry: 0 });
      // The PriceUpdate every feed shares; the venue's own DTO is `detail`.
      expect(event.data).toMatchObject({
        source: 'uniswap-v3',
        pair: 'ETH/USDC',
        baseToken: 'ETH',
        quoteToken: 'USDC',
        price: event.data.detail.price,
        blockNumber: block,
      });
      expect(event.data.detail).toMatchObject({
        pool,
        baseToken: 'WETH',
        quoteToken: 'USDC',
        feePips: 500,
        tickSpacing: 10,
        sqrtPriceX96: RECORDED_V3.sqrtPriceX96.toString(),
        tick: RECORDED_V3.tick,
        liquidity: RECORDED_V3.liquidity.toString(),
        tickRange: { tickLower: 202190, tickUpper: 202200 },
        liquidityRange: { tickLower: 202190, tickUpper: 202200 },
        source: 'slot0',
        blockNumber: block,
        transactionHash: null,
        logIndex: null,
        lpFeeBps: 5,
      });
      const { price, tickRange } = event.data.detail;
      expect(Number(tickRange.priceLow)).toBeLessThan(Number(price));
      expect(Number(price)).toBeLessThan(Number(tickRange.priceHigh));
    });

    it('quotes each ticket size from tick state read over RPC, matching mainnet QuoterV2', async () => {
      const {
        data: { detail: data },
      } = await firstValueFrom(sse.ethUsdcV3Price());

      // eth_gasPrice from anvil, not a hard-coded value.
      expect(BigInt(data.gas.gasPriceWei)).toBeGreaterThan(0n);
      expect(data.gas.gasUnits).toBe(Number(SWAP_GAS_UNITS));
      expect(data.quotes.map((q) => `${q.side}:${q.notional}`)).toEqual(
        TICKET_SIZES.flatMap((n) => [`buy:${n}`, `sell:${n}`]),
      );
      expect(data.quotes[0]).toMatchObject({
        side: 'buy',
        amountIn: '10.000000',
        amountOut: RECORDED_V3_BUY_10_USDC_OUT,
        lpFee: '0.005000',
        ticksCrossed: 0,
      });
      for (const q of data.quotes) {
        expect(Number(q.slippageBps)).toBeGreaterThanOrEqual(5);
        expect(Number(q.allInSlippageBps)).toBeGreaterThan(
          Number(q.slippageBps),
        );
      }
    });

    it('pushes the pool state from on-chain Swap events', async () => {
      const events = collect();
      await waitFor(() => events.length === 1);
      await waitFor(async () => (await sdk.swapListenerCount()) === 1);

      const receipt = await v3Swap(anvil, pool, NUDGED);
      await waitFor(() => events.length === 2);
      await v3Swap(anvil, pool, UP_TWO_RANGES);
      await waitFor(() => events.length === 3);

      expect(events[1].data.detail).toMatchObject({
        source: 'Swap',
        sqrtPriceX96: NUDGED.sqrtPriceX96.toString(),
        tick: RECORDED_V3.tick,
        blockNumber: Number(receipt.blockNumber),
        transactionHash: receipt.transactionHash,
        logIndex: 0,
      });
      expect(events[2].data.detail).toMatchObject({
        tick: 202215,
        tickRange: { tickLower: 202210, tickUpper: 202220 },
        liquidityRange: { tickLower: 202210, tickUpper: 202220 },
      });
      // A higher tick is a cheaper ETH.
      expect(Number(events[2].data.detail.price)).toBeLessThan(
        Number(events[1].data.detail.price),
      );
    });

    it('re-reads slot0 after a Mint adds liquidity in range', async () => {
      const events = collect();
      await waitFor(() => events.length === 1);

      const receipt = await v3Mint(
        anvil,
        pool,
        202150,
        202250,
        RECORDED_V3.liquidity,
      );
      await waitFor(() => events.length === 2);

      expect(events[1].data.detail).toMatchObject({
        source: 'Mint',
        blockNumber: Number(receipt.blockNumber),
        transactionHash: receipt.transactionHash,
        liquidity: (RECORDED_V3.liquidity * 2n).toString(),
        sqrtPriceX96: RECORDED_V3.sqrtPriceX96.toString(),
      });
      // Twice the liquidity: a $1000 buy moves the price about half as much.
      const impact = (e: MessageEvent<UniswapV3PriceUpdate>) =>
        Number(
          e.data.detail.quotes.find(
            (q) => q.side === 'buy' && q.notional === '1000',
          )!.priceImpactBps,
        );
      expect(impact(events[1])).toBeLessThan(impact(events[0]));
    });

    it(`GET ${SSE_PATH} streams text/event-stream frames over HTTP`, async () => {
      const { contentType, frames } = await readSseFrames(await listenUrl(), 1);

      expect(contentType).toContain('text/event-stream');
      expect(frames[0].id).toBe('0');
      expect(
        (JSON.parse(frames[0].data) as UniswapV3PriceUpdate).detail,
      ).toMatchObject({
        sqrtPriceX96: RECORDED_V3.sqrtPriceX96.toString(),
        source: 'slot0',
      });
    });

    it(
      'reconnects after the WebSocket drops, re-reads slot0, then pushes Swaps again',
      async () => {
        const events = collect();
        await waitFor(() => events.length === 1);

        proxy.dropConnections();
        await waitFor(() => sdk.rpcServerStatus === 'Not Connected');
        // Mined while the app is offline: no Swap reaches it.
        await v3Swap(anvil, pool, NUDGED);

        await waitFor(() => events.length === 2);
        expect(events[1].data.detail).toMatchObject({
          source: 'slot0',
          sqrtPriceX96: NUDGED.sqrtPriceX96.toString(),
        });

        await waitFor(async () => (await sdk.swapListenerCount()) === 1);
        await v3Swap(anvil, pool, UP_TWO_RANGES);
        await waitFor(() => events.length === 3);
        expect(events[2].data.detail).toMatchObject({
          source: 'Swap',
          tick: 202215,
        });
      },
      RECOVERY_MS * 3,
    );
  });

  it('refuses to boot against a V3 pool that does not hold USDC/WETH', async () => {
    const swapped = await deployMockV3Pool(anvil, [
      USDC_WETH.token1.address,
      USDC_WETH.token0.address,
    ]);
    const previous = process.env.ETHERS_V3_POOL_ADDRESS;
    process.env.ETHERS_V3_POOL_ADDRESS = swapped;
    const app = await create();
    try {
      await expect(app.init()).rejects.toThrow(
        `V3 pool ${swapped} holds ${USDC_WETH.token1.address}/${USDC_WETH.token0.address}, expected USDC/WETH`,
      );
    } finally {
      // A failed init() skips the shutdown hooks; close() runs them, closing the socket.
      await app.close();
      process.env.ETHERS_V3_POOL_ADDRESS = previous;
    }
  });
});

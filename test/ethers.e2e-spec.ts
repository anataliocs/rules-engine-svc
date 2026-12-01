import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { App } from 'supertest/types';
import { firstValueFrom, Subscription } from 'rxjs';
import { StartedWiremockContainer } from '@hellaweb3/wiremock-testcontainers-nodejs';
import { AppModule } from '../src/app.module';
import {
  EthersSdkService,
  RECONNECT_BASE_DELAY_MS,
} from '../src/etherssdk/ethers.sdk.service';
import { SpotPrice } from '../src/ethers/dto/spot-price';
import { USDC_WETH } from '../src/ethers/ethers.service';
import EthersSseController, {
  SPOT_PRICE_RETRY_BASE_MS,
} from '../src/ethers/ethers.sse.controller';
import {
  startCoinbaseWiremock,
  useCoinbaseWiremock,
} from './support/coinbase-stubs';
import {
  deployMockPair,
  EthersAnvil,
  RECORDED_PRICE,
  RECORDED_RESERVES,
  setReserves,
  startEthersAnvil,
  usdc,
  useEthersAnvil,
  weth,
} from './support/ethers-anvil';
import { readSseFrames } from './support/sse';
import { TcpProxy } from './support/tcp-proxy';

const SSE_PATH = '/ethers/sse/eth-usdc-price/';

/** Worst case from a dropped socket to a resubscribed stream, with margin. */
const RECOVERY_MS = (RECONNECT_BASE_DELAY_MS + SPOT_PRICE_RETRY_BASE_MS) * 3;

const idOf = (event: MessageEvent<SpotPrice>): number =>
  (event as unknown as { id: number }).id;

/** Polls `check` until it returns true (real timers). */
async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = RECOVERY_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('Ethers Uniswap V2 spot price (e2e)', () => {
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
      useEthersAnvil(proxy.wsUrl, pair),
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
    return moduleFixture.createNestApplication<INestApplication<App>>();
  }

  async function boot(): Promise<INestApplication<App>> {
    const app = await create();
    await app.init();
    return app;
  }

  describe('with the app booted', () => {
    let app: INestApplication<App>;
    let sse: EthersSseController;
    let sdk: EthersSdkService;
    const held: Subscription[] = [];

    /** Subscribes to the stream for the rest of the test, collecting events. */
    function collect(): MessageEvent<SpotPrice>[] {
      const events: MessageEvent<SpotPrice>[] = [];
      held.push(sse.ethUsdcPrice().subscribe((e) => events.push(e)));
      return events;
    }

    beforeEach(async () => {
      app = await boot();
      sse = app.get(EthersSseController);
      sdk = app.get(EthersSdkService);
    });

    afterEach(async () => {
      held.splice(0).forEach((s) => s.unsubscribe());
      await app?.close();
      await wiremock.reset();
      // Back to the recorded reserves for the next test.
      await setReserves(
        anvil,
        pair,
        RECORDED_RESERVES.reserve0,
        RECORDED_RESERVES.reserve1,
      );
    });

    async function listenUrl(): Promise<string> {
      await app.listen(0);
      return `${await app.getUrl()}${SSE_PATH}`.replace('[::1]', '127.0.0.1');
    }

    it('boots connected over a WebSocket to the pair it was given', async () => {
      expect(sdk.rpcServerStatus).toBe('Connected');
      expect(sdk.pairAddress).toBe(pair);
      expect(await sdk.getTokens()).toEqual({
        token0: USDC_WETH.token0.address,
        token1: USDC_WETH.token1.address,
      });
    });

    it('emits a getReserves snapshot of the on-chain reserves first', async () => {
      const block = Number(await anvil.testClient.getBlockNumber());

      const event = await firstValueFrom(sse.ethUsdcPrice());

      expect(event).toMatchObject({ type: 'message', id: 0, retry: 0 });
      expect(event.data).toMatchObject({
        pair,
        baseToken: 'WETH',
        quoteToken: 'USDC',
        price: RECORDED_PRICE,
        reserve0: RECORDED_RESERVES.reserve0.toString(),
        reserve1: RECORDED_RESERVES.reserve1.toString(),
        source: 'getReserves',
        blockNumber: block,
        transactionHash: null,
        logIndex: null,
      });
    });

    it('pushes the spot price from an on-chain Sync event', async () => {
      const events = collect();
      await waitFor(() => events.length === 1);

      const receipt = await setReserves(anvil, pair, usdc(2000), weth(1));
      await waitFor(() => events.length === 2);

      expect(idOf(events[1])).toBe(1);
      expect(events[1].data).toMatchObject({
        price: '2000.000000',
        reserve0: usdc(2000).toString(),
        reserve1: weth(1).toString(),
        source: 'Sync',
        blockNumber: Number(receipt.blockNumber),
        transactionHash: receipt.transactionHash,
        logIndex: 0,
      });
    });

    it('emits only when the price changes', async () => {
      const events = collect();
      await waitFor(() => events.length === 1);

      // Both reserves doubled: liquidity added, same price -> suppressed.
      await setReserves(
        anvil,
        pair,
        RECORDED_RESERVES.reserve0 * 2n,
        RECORDED_RESERVES.reserve1 * 2n,
      );
      await setReserves(anvil, pair, usdc(1700.5), weth(1));
      await waitFor(() => events.length === 2);

      expect(events.map((e) => [idOf(e), e.data.price])).toEqual([
        [0, RECORDED_PRICE],
        [1, '1700.500000'],
      ]);
    });

    it(`GET ${SSE_PATH} streams text/event-stream frames over HTTP`, async () => {
      const { contentType, frames } = await readSseFrames(await listenUrl(), 1);

      expect(contentType).toContain('text/event-stream');
      expect(frames[0].id).toBe('0');
      expect(JSON.parse(frames[0].data)).toMatchObject({
        price: RECORDED_PRICE,
        source: 'getReserves',
      });
    });

    it('pushes a Sync event to an HTTP client', async () => {
      // Keep the shared stream open and subscribed before mining.
      const events = collect();
      await waitFor(() => events.length === 1);
      const reading = readSseFrames(await listenUrl(), 2);
      await waitFor(async () => (await sdk.syncListenerCount()) === 1);

      const receipt = await setReserves(anvil, pair, usdc(1999.25), weth(1));
      const { frames } = await reading;

      expect(frames.map((f) => f.id)).toEqual(['0', '1']);
      expect(JSON.parse(frames[1].data)).toMatchObject({
        price: '1999.250000',
        source: 'Sync',
        transactionHash: receipt.transactionHash,
      });
    });

    it('shares one Sync subscription between clients and drops it after the last one leaves', async () => {
      const url = await listenUrl();
      const [a, b] = await Promise.all([
        readSseFrames(url, 1),
        readSseFrames(url, 1),
      ]);
      expect(a.frames[0].data).toBe(b.frames[0].data);

      const first = collect();
      const second = collect();
      await waitFor(() => first.length === 1 && second.length === 1);
      expect(await sdk.syncListenerCount()).toBe(1);

      held.splice(0).forEach((s) => s.unsubscribe());
      await waitFor(async () => (await sdk.syncListenerCount()) === 0);
    });

    it(
      'reconnects after the WebSocket drops, fills the gap with a fresh snapshot, then pushes again',
      async () => {
        const events = collect();
        await waitFor(() => events.length === 1);

        proxy.dropConnections();
        await waitFor(() => sdk.rpcServerStatus === 'Not Connected');
        // Mined while the app is offline: no Sync reaches it.
        await setReserves(anvil, pair, usdc(2000), weth(1));

        await waitFor(() => events.length === 2);
        expect(sdk.rpcServerStatus).toBe('Connected');
        expect(events[1].data).toMatchObject({
          price: '2000.000000',
          source: 'getReserves',
        });

        await waitFor(async () => (await sdk.syncListenerCount()) === 1);
        await setReserves(anvil, pair, usdc(2100), weth(1));
        await waitFor(() => events.length === 3);
        expect(events[2].data).toMatchObject({
          price: '2100.000000',
          source: 'Sync',
        });
      },
      RECOVERY_MS * 3,
    );
  });

  it('refuses to boot against a pair that does not hold USDC/WETH', async () => {
    const swapped = await deployMockPair(anvil, [
      USDC_WETH.token1.address,
      USDC_WETH.token0.address,
    ]);
    process.env.ETHERS_PAIR_ADDRESS = swapped;
    const app = await create();
    try {
      await expect(app.init()).rejects.toThrow(
        `Pair ${swapped} holds ${USDC_WETH.token1.address}/${USDC_WETH.token0.address}, expected USDC/WETH`,
      );
    } finally {
      // A failed init() skips the shutdown hooks; close() runs them, closing the socket.
      await app.close();
      process.env.ETHERS_PAIR_ADDRESS = pair;
    }
  });
});

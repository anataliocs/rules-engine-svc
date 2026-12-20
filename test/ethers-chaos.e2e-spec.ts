import { StartedWiremockContainer } from '@hellaweb3/wiremock-testcontainers-nodejs';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Subscription } from 'rxjs';
import { App } from 'supertest/types';
import { Network, StartedNetwork } from 'testcontainers';

import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import {
  UniswapV2PriceUpdate,
  UniswapV3PriceUpdate,
} from '../src/ethers/dto/price-updates';
import { SPOT_PRICE_RETRY_BASE_MS } from '../src/ethers/ethers.service';
import EthersSseController from '../src/ethers/ethers.sse.controller';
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
  MockV4,
  RECORDED_PRICE,
  RECORDED_V3,
  sendSetReserves,
  setReserves,
  startEthersAnvil,
  usdc,
  useEthersAnvil,
  v3Mint,
  v3Swap,
  weth,
} from './support/ethers-anvil';
import {
  addStubs,
  callsTo,
  contractCalls,
  delayedProxy,
  failCalls,
  failOnce,
  PROXY_TO_ANVIL,
  removeStub,
  RPC_PATH,
  SELECTORS,
} from './support/rpc-faults';
import {
  addToxic,
  AnvilWsProxy,
  removeAllToxics,
  startAnvilWsProxy,
  wsCutAfter,
  wsLatency,
  wsResetPeer,
} from './support/ws-faults';

/**
 * Chaos tests: the on-chain feeds against a node that misbehaves.
 *
 *                 ┌──HTTP reads──▶ WireMock /rpc ──proxy──┐
 *   app (Nest) ───┤                                       ├──▶ anvil:8545
 *                 └──WebSocket───▶ Toxiproxy :8666 ──tcp──┘
 *
 * Anvil, WireMock and Toxiproxy share a Docker network. Every response is
 * real anvil data until a test injects a fault: a WireMock stub for one
 * JSON-RPC method or contract function (HTTP status, connection fault,
 * broken body, delay, rate limit), or a Toxiproxy toxic on the live
 * WebSocket (cut mid-frame, TCP reset, latency).
 *
 * @see https://hellalabs.dev/on-chain-chaos-engineering-ethereum-wiremock-anvil/
 */

/** The latency the brief asks for, on one method or on the socket. */
const LATENCY_MS = 1_500;

/** Worst case from a dropped socket to a resubscribed stream, with margin. */
const RECOVERY_MS = (RECONNECT_BASE_DELAY_MS + SPOT_PRICE_RETRY_BASE_MS) * 3;

/** Same tick as recorded, slightly lower price. */
const NUDGED = {
  ...RECORDED_V3,
  sqrtPriceX96: RECORDED_V3.sqrtPriceX96 - 10n ** 20n,
};

const idOf = (event: MessageEvent<unknown>): number =>
  (event as unknown as { id: number }).id;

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

describe('Ethers feeds under RPC faults (e2e, WireMock + Toxiproxy in front of anvil)', () => {
  let network: StartedNetwork;
  let anvil: EthersAnvil;
  let wiremock: StartedWiremockContainer;
  let ws: AnvilWsProxy;
  let v4: MockV4;
  const restoreEnv: (() => void)[] = [];

  beforeAll(async () => {
    network = await new Network().start();
    [anvil, wiremock, ws] = await Promise.all([
      startEthersAnvil(network),
      // One WireMock serves the recorded Coinbase APIs and proxies /rpc to anvil.
      startCoinbaseWiremock((container) =>
        container
          .withNetwork(network)
          .withMapping('json-rpc/proxy-to-anvil', { json: PROXY_TO_ANVIL }),
      ),
      startAnvilWsProxy(network),
    ]);
    // Booting needs a V4 pool too; no test here touches it, so one will do.
    v4 = await deployMockV4(anvil);
    restoreEnv.push(useCoinbaseWiremock(wiremock));
  }, 180_000);

  afterAll(async () => {
    restoreEnv.forEach((restore) => restore());
    await Promise.allSettled([
      wiremock?.stop(),
      ws?.toxiproxy.stop(),
      anvil?.stop(),
    ]);
    await network?.stop();
  });

  let app: INestApplication<App>;
  let sse: EthersSseController;
  let sdk: EthersSdkService;
  let pair: `0x${string}`;
  let pool: `0x${string}`;
  const held: Subscription[] = [];

  function collectV2(): MessageEvent<UniswapV2PriceUpdate>[] {
    const events: MessageEvent<UniswapV2PriceUpdate>[] = [];
    held.push(sse.ethUsdcPrice().subscribe((e) => events.push(e)));
    return events;
  }

  function collectV3(): MessageEvent<UniswapV3PriceUpdate>[] {
    const events: MessageEvent<UniswapV3PriceUpdate>[] = [];
    held.push(sse.ethUsdcV3Price().subscribe((e) => events.push(e)));
    return events;
  }

  // Fresh contracts per test (no state leaks between faults), then boot the
  // app: WebSocket through Toxiproxy, HTTP reads through WireMock.
  beforeEach(async () => {
    [pair, pool] = [await deployMockPair(anvil), await deployMockV3Pool(anvil)];
    restoreEnv.push(
      useEthersAnvil(
        ws.wsUrl,
        { pair, v3Pool: pool, v4 },
        wiremock.getUrl(RPC_PATH),
      ),
    );
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication<INestApplication<App>>();
    setupApp(app); // as main.ts: CORS and the WebSocket adapter
    await app.init();
    sse = app.get(EthersSseController);
    sdk = app.get(EthersSdkService);
    await wiremock.resetRequests(); // ignore boot-time reads
  });

  afterEach(async () => {
    held.splice(0).forEach((s) => s.unsubscribe());
    await removeAllToxics(ws);
    await app?.close();
    await wiremock.reset(); // drop runtime fault stubs and scenarios, clear the journal
    restoreEnv.pop()?.();
  });

  it('is transparent without faults: reads over HTTP via WireMock, events over the WebSocket via Toxiproxy', async () => {
    const events = collectV2();
    await waitFor(() => events.length === 1);
    await waitFor(async () => (await sdk.syncListenerCount()) === 1);
    await setReserves(anvil, pair, usdc(2000), weth(1));
    await waitFor(() => events.length === 2);

    expect(
      events.map((e) => [e.data.detail.source, e.data.detail.price]),
    ).toEqual([
      ['getReserves', RECORDED_PRICE],
      ['Sync', '2000.000000'],
    ]);
    // The snapshot's reads went through the proxy, one call per request.
    expect(await wiremock.countRequests(callsTo('eth_blockNumber'))).toBe(1);
    expect(
      await wiremock.countRequests(contractCalls(SELECTORS.getReserves)),
    ).toBe(1);
    // Gas is read once per block: the snapshot's, then the Sync's.
    expect(await wiremock.countRequests(callsTo('eth_gasPrice'))).toBe(2);
    // The Sync came over the WebSocket: no HTTP polling for logs.
    expect(await wiremock.countRequests(callsTo('eth_getLogs'))).toBe(0);
  });

  describe('HTTP faults (WireMock)', () => {
    it('HTTP 503 on eth_gasPrice: the update is still pushed, priced with the last known gas, without retrying', async () => {
      const events = collectV2();
      await waitFor(() => events.length === 1);
      await waitFor(async () => (await sdk.syncListenerCount()) === 1);
      await addStubs(
        wiremock,
        failCalls(callsTo('eth_gasPrice'), {
          status: 503,
          body: 'Service Unavailable',
        }),
      );
      await wiremock.resetRequests();

      await setReserves(anvil, pair, usdc(2000), weth(1));
      await waitFor(() => events.length === 2);

      expect(events[1].data.detail).toMatchObject({
        source: 'Sync',
        price: '2000.000000',
      });
      // The snapshot block's gas price, repriced in USDC at the new mid.
      expect(events[1].data.detail.gas.gasPriceWei).toBe(
        events[0].data.detail.gas.gasPriceWei,
      );
      expect(Number(events[1].data.detail.gas.cost)).toBeGreaterThan(
        Number(events[0].data.detail.gas.cost),
      );
      // ethers does not retry a 503.
      expect(await wiremock.countRequests(callsTo('eth_gasPrice'))).toBe(1);
    });

    it.each(['CONNECTION_RESET_BY_PEER', 'MALFORMED_RESPONSE_CHUNK'])(
      'connection reset mid-response (%s) on the getReserves snapshot: the stream retries with backoff and recovers',
      async (fault) => {
        await addStubs(
          wiremock,
          failOnce(contractCalls(SELECTORS.getReserves), { fault }, 'reset'),
        );
        const started = Date.now();

        const events = collectV2();
        await waitFor(() => events.length === 1);

        expect(Date.now() - started).toBeGreaterThanOrEqual(
          SPOT_PRICE_RETRY_BASE_MS,
        );
        expect(events[0].data.detail).toMatchObject({
          source: 'getReserves',
          price: RECORDED_PRICE,
        });
        expect(idOf(events[0])).toBe(0);
        // The failed read, then the one after the stream resubscribed.
        expect(
          await wiremock.countRequests(contractCalls(SELECTORS.getReserves)),
        ).toBe(2);
        expect(await wiremock.countRequests(callsTo('eth_blockNumber'))).toBe(
          2,
        );
      },
      RECOVERY_MS,
    );

    it.each([
      ['an empty response', { fault: 'EMPTY_RESPONSE' }],
      [
        'a truncated JSON body',
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
          body: '{"jsonrpc":"2.0","id":1,"result":"0x00000000',
        },
      ],
    ])(
      'V3 tick reads get %s after a Mint: that update is skipped and the stream keeps going',
      async (_label, response) => {
        const events = collectV3();
        await waitFor(() => events.length === 1);
        await wiremock.resetRequests(); // forget the start-up tick reads
        const [stubId] = await addStubs(
          wiremock,
          failCalls(contractCalls(SELECTORS.tickBitmap), response),
        );

        // The Mint drops the tick cache, and reloading it fails. The first
        // read to reach WireMock gets the fault, and one failure skips it.
        await v3Mint(anvil, pool, 202150, 202250, RECORDED_V3.liquidity);
        await waitFor(
          async () =>
            (await wiremock.countRequests(
              contractCalls(SELECTORS.tickBitmap),
            )) > 0,
        );
        // The node recovers; the next Swap reloads the ticks.
        await removeStub(wiremock, stubId);
        await v3Swap(anvil, pool, {
          ...NUDGED,
          liquidity: RECORDED_V3.liquidity * 2n,
        });
        await waitFor(() => events.length === 2);

        // Updates are mapped in order: the Mint would have come first.
        expect(events.map((e) => [idOf(e), e.data.detail.source])).toEqual([
          [0, 'slot0'],
          [1, 'Swap'],
        ]);
        expect(events[1].data.detail.quotes).toHaveLength(10);
        expect(events[1].data.detail.liquidity).toBe(
          (RECORDED_V3.liquidity * 2n).toString(),
        );
        // Same subscription throughout: no resubscribe.
        expect(await sdk.swapListenerCount()).toBe(1);
      },
    );

    it(
      `${LATENCY_MS} ms of latency on eth_blockNumber: pushed events don't wait for the slow snapshot, which can't roll the price back`,
      async () => {
        await addStubs(
          wiremock,
          failCalls(callsTo('eth_blockNumber'), delayedProxy(LATENCY_MS)),
        );
        const started = Date.now();
        const events = collectV2();
        // The snapshot starts only once the node has confirmed the Sync
        // subscription (`syncListenerCount` is ethers' local count only).
        await waitFor(
          async () =>
            (await wiremock.countRequests(callsTo('eth_blockNumber'))) === 1,
        );

        // Mined while the snapshot's eth_blockNumber is still in flight
        // (sent without receipt polling, so it lands well inside the delay).
        await sendSetReserves(anvil, pair, usdc(2000), weth(1));
        await waitFor(() => events.length === 1);
        // Pushed before the slow snapshot even got to its eth_call.
        expect(
          await wiremock.countRequests(contractCalls(SELECTORS.getReserves)),
        ).toBe(0);

        // Let the slow snapshot finish, then push one more Sync behind it.
        await waitFor(
          async () =>
            (await wiremock.countRequests(
              contractCalls(SELECTORS.getReserves),
            )) === 1,
        );
        expect(Date.now() - started).toBeGreaterThanOrEqual(LATENCY_MS);
        await setReserves(anvil, pair, usdc(2100), weth(1));
        await waitFor(() => events.length === 2);

        // The snapshot was older than (or equal to) the first Sync: dropped.
        expect(
          events.map((e) => [e.data.detail.source, e.data.detail.price]),
        ).toEqual([
          ['Sync', '2000.000000'],
          ['Sync', '2100.000000'],
        ]);
      },
      LATENCY_MS * 4,
    );

    it('429 Too Many Requests on getReserves that clears after one retry: ethers retries it, the stream never notices', async () => {
      await addStubs(
        wiremock,
        failOnce(
          contractCalls(SELECTORS.getReserves),
          { status: 429, body: 'Too Many Requests' },
          'rate-limit',
        ),
      );

      const events = collectV2();
      await waitFor(() => events.length === 1);

      expect(events[0].data.detail).toMatchObject({
        source: 'getReserves',
        price: RECORDED_PRICE,
      });
      // The 429, then ethers' own retry, which the proxy answered.
      expect(
        await wiremock.countRequests(contractCalls(SELECTORS.getReserves)),
      ).toBe(2);
      // One snapshot: the stream did not error and resubscribe.
      expect(await wiremock.countRequests(callsTo('eth_blockNumber'))).toBe(1);
    });
  });

  describe('WebSocket faults (Toxiproxy)', () => {
    it.each([
      ['cut mid-frame (limit_data)', wsCutAfter(64)],
      ['reset by peer (reset_peer)', wsResetPeer()],
    ])(
      'connection %s while a Sync is in flight: the SDK reconnects and a fresh snapshot fills the gap',
      async (_label, toxic) => {
        const events = collectV2();
        await waitFor(() => events.length === 1);
        await waitFor(async () => (await sdk.syncListenerCount()) === 1);

        await addToxic(ws, toxic);
        await setReserves(anvil, pair, usdc(2000), weth(1));
        await waitFor(() => sdk.rpcServerStatus === 'Not Connected');
        await removeAllToxics(ws);

        await waitFor(() => events.length === 2);
        expect(sdk.rpcServerStatus).toBe('Connected');
        expect(events[1].data.detail).toMatchObject({
          source: 'getReserves',
          price: '2000.000000',
        });

        // Subscribed again: new Syncs arrive over the new socket.
        await waitFor(async () => (await sdk.syncListenerCount()) === 1);
        await setReserves(anvil, pair, usdc(2100), weth(1));
        await waitFor(() => events.length === 3);
        expect(events[2].data.detail).toMatchObject({
          source: 'Sync',
          price: '2100.000000',
        });
      },
      RECOVERY_MS * 3,
    );

    it(
      `${LATENCY_MS} ms of latency on the WebSocket: Sync events arrive late but correct, with no reconnect`,
      async () => {
        const events = collectV2();
        await waitFor(() => events.length === 1);
        await waitFor(async () => (await sdk.syncListenerCount()) === 1);
        await addToxic(ws, wsLatency(LATENCY_MS));

        const mined = Date.now();
        await setReserves(anvil, pair, usdc(2000), weth(1));
        await setReserves(anvil, pair, usdc(2100), weth(1));
        await waitFor(() => events.length === 3, LATENCY_MS * 3);

        expect(Date.now() - mined).toBeGreaterThanOrEqual(LATENCY_MS);
        expect(events.map((e) => [idOf(e), e.data.detail.price])).toEqual([
          [0, RECORDED_PRICE],
          [1, '2000.000000'],
          [2, '2100.000000'],
        ]);
        expect(sdk.rpcServerStatus).toBe('Connected');
        // Still the first snapshot's subscription.
        expect(await wiremock.countRequests(callsTo('eth_blockNumber'))).toBe(
          1,
        );
      },
      LATENCY_MS * 4,
    );
  });
});

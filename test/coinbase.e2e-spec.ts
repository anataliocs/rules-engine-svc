import { StartedWiremockContainer } from '@hellaweb3/wiremock-testcontainers-nodejs';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { firstValueFrom, take, toArray } from 'rxjs';
import { App } from 'supertest/types';

import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { PRICE_POLL_INTERVAL_MS } from '../src/coinbase/coinbase.service';
import CoinbaseSseController from '../src/coinbase/coinbase.sse.controller';
import {
  CoinbasePriceUpdate,
  TokenPrice,
} from '../src/coinbase/dto/token-price';
import {
  addStubs,
  ethUsdcPollReturns,
  ethUsdcPolls,
  pollSequence,
  priced,
  RECORDED_ETH_USDC,
  serverTimeCalls,
  startCoinbaseWiremock,
  useCoinbaseWiremock,
} from './support/coinbase-stubs';
import { startEthersUpstream } from './support/ethers-anvil';
import { readSseFrames } from './support/sse';

const SSE_PATH = '/coinbase/sse/eth-usdc-price/';

/**
 * `buildMessageEvent` emits Nest's SSE shape `{ type, id, data, retry }`,
 * typed as the DOM `MessageEvent` (which has no `id`). Read the tick id here.
 */
const idOf = (event: MessageEvent<CoinbasePriceUpdate>): number =>
  (event as unknown as { id: number }).id;

/** The `TokenPrice` the app should map the recorded product response to. */
const RECORDED_TOKEN_PRICE: Omit<TokenPrice, 'timestamp'> = {
  productId: RECORDED_ETH_USDC.product_id,
  baseCurrency: RECORDED_ETH_USDC.base_currency_id,
  quoteCurrency: RECORDED_ETH_USDC.quote_currency_id,
  price: RECORDED_ETH_USDC.price,
  priceChangePercent24h: RECORDED_ETH_USDC.price_percentage_change_24h,
};

describe('Coinbase API (e2e)', () => {
  let wiremock: StartedWiremockContainer;
  let restoreEnv: () => void;
  let ethers: { stop: () => Promise<void> };
  let app: INestApplication<App>;
  let sse: CoinbaseSseController;

  beforeAll(async () => {
    [wiremock, ethers] = await Promise.all([
      startCoinbaseWiremock(),
      startEthersUpstream(),
    ]);
    restoreEnv = useCoinbaseWiremock(wiremock);
  }, 120_000);

  beforeEach(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    setupApp(app); // as main.ts: CORS and the WebSocket adapter
    await app.init();
    sse = app.get(CoinbaseSseController);
  });

  afterEach(async () => {
    await app?.close();
    await wiremock.reset(); // drop runtime stubs and scenarios, clear the journal
  });

  afterAll(async () => {
    restoreEnv?.();
    await Promise.allSettled([wiremock?.stop(), ethers?.stop()]);
  });

  async function listenUrl(): Promise<string> {
    await app.listen(0);
    return `${await app.getUrl()}${SSE_PATH}`.replace('[::1]', '127.0.0.1');
  }

  it('boots against WireMock, checking Coinbase server time once', async () => {
    expect(await wiremock.countRequests(serverTimeCalls)).toBe(1);
  });

  it('SSE controller emits the recorded ETH-USDC price as a MessageEvent', async () => {
    const event = await firstValueFrom(sse.ethUsdcPrice());

    expect(event).toMatchObject({ type: 'message', id: 0, retry: 0 });
    expect(event.data).toMatchObject({
      source: 'coinbase',
      pair: 'ETH/USDC',
      baseToken: 'ETH',
      quoteToken: 'USDC',
      price: RECORDED_ETH_USDC.price,
      timestamp: event.data.detail.timestamp,
      blockNumber: null,
    });
    expect(event.data.detail).toMatchObject(RECORDED_TOKEN_PRICE);
    expect(new Date(event.data.timestamp).toString()).not.toBe('Invalid Date');
    expect(await wiremock.countRequests(ethUsdcPolls)).toBe(1);
  });

  it(`GET ${SSE_PATH} streams text/event-stream frames over HTTP`, async () => {
    const { contentType, frames } = await readSseFrames(await listenUrl(), 1);

    expect(contentType).toContain('text/event-stream');
    expect(frames[0].id).toBe('0');
    expect(JSON.parse(frames[0].data)).toMatchObject({
      source: 'coinbase',
      detail: RECORDED_TOKEN_PRICE,
    });
  });

  it('shares one Coinbase poll between concurrent HTTP clients', async () => {
    const url = await listenUrl();
    const [a, b] = await Promise.all([
      readSseFrames(url, 1),
      readSseFrames(url, 1),
    ]);

    expect(a.frames[0].data).toBe(b.frames[0].data);
    expect(await wiremock.countRequests(ethUsdcPolls)).toBe(1);
  });

  it(
    'skips a failed Coinbase poll and keeps the stream open',
    async () => {
      await addStubs(
        wiremock,
        ...pollSequence('outage', { status: 503 }, priced('1700.00')),
      );

      const event = await firstValueFrom(sse.ethUsdcPrice());

      expect(idOf(event)).toBe(0); // poll 1 failed and sent nothing; ids count events
      expect(event.data.price).toBe('1700.00');
      expect(await wiremock.countRequests(ethUsdcPolls)).toBe(2);
    },
    PRICE_POLL_INTERVAL_MS * 3,
  );

  it(
    'emits only when the price changes',
    async () => {
      await addStubs(
        wiremock,
        ...pollSequence(
          'flat-then-up',
          priced('1650.00'),
          priced('1650.00'),
          priced('1651.25'),
        ),
      );

      const events = await firstValueFrom(
        sse.ethUsdcPrice().pipe(take(2), toArray()),
      );

      expect(events.map((e) => [idOf(e), e.data.price])).toEqual([
        [0, '1650.00'],
        [1, '1651.25'], // poll 2 repeated 1650.00 and was suppressed
      ]);
      expect(await wiremock.countRequests(ethUsdcPolls)).toBe(3);
    },
    PRICE_POLL_INTERVAL_MS * 4,
  );

  it(
    'stops polling Coinbase once the last client disconnects',
    async () => {
      await firstValueFrom(sse.ethUsdcPrice());
      await new Promise((resolve) =>
        setTimeout(resolve, PRICE_POLL_INTERVAL_MS * 1.5),
      );

      expect(await wiremock.countRequests(ethUsdcPolls)).toBe(1);
    },
    PRICE_POLL_INTERVAL_MS * 3,
  );

  it('keeps the SSE connection open while every Coinbase poll fails', async () => {
    await addStubs(wiremock, ethUsdcPollReturns({ status: 500 }));
    const url = await listenUrl();

    // No price is available, so no frame arrives; the connection stays open.
    await expect(readSseFrames(url, 1, 2_000)).rejects.toThrow();
    expect(await wiremock.countRequests(ethUsdcPolls)).toBeGreaterThanOrEqual(
      1,
    );
  });
});

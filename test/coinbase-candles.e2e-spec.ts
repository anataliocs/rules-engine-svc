import { StartedWiremockContainer } from '@hellaweb3/wiremock-testcontainers-nodejs';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { firstValueFrom, take, toArray } from 'rxjs';
import { App } from 'supertest/types';

import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { CANDLE_POLL_INTERVAL_MS } from '../src/coinbase/coinbase.service';
import CoinbaseSseController from '../src/coinbase/coinbase.sse.controller';
import { Candle } from '../src/coinbase/dto/candle';
import {
  addStubs,
  candles,
  ethUsdCandlePolls,
  exchangeProductCalls,
  RECORDED_ETH_USD_CANDLES,
  RecordedCandle,
  requestSequence,
  startCoinbaseWiremock,
  stubReturns,
  useCoinbaseWiremock,
} from './support/coinbase-stubs';
import { startEthersUpstream } from './support/ethers-anvil';
import { readSseFrames } from './support/sse';

const SSE_PATH = '/coinbase/sse/eth-usd-candles/';

/** See `idOf` in coinbase.e2e-spec.ts. */
const idOf = (event: MessageEvent<Candle>): number =>
  (event as unknown as { id: number }).id;

/** The `Candle` DTO the app should map a recorded candle tuple to. */
function toCandle([
  time,
  low,
  high,
  open,
  close,
  volume,
]: RecordedCandle): Candle {
  return {
    productId: 'ETH-USD',
    granularity: 60,
    start: new Date(time * 1000).toISOString(),
    open,
    high,
    low,
    close,
    volume,
  };
}

const [NEWEST] = RECORDED_ETH_USD_CANDLES;

/** `NEWEST` with a different close/volume: the same bucket, still forming. */
const updated = (close: number, volume: number): RecordedCandle => [
  NEWEST[0],
  Math.min(NEWEST[1], close),
  Math.max(NEWEST[2], close),
  NEWEST[3],
  close,
  volume,
];

/** The bucket after `NEWEST`. */
const nextBucket = (close: number): RecordedCandle => [
  NEWEST[0] + 60,
  close,
  close,
  close,
  close,
  1,
];

describe('Coinbase OHLCV candles (e2e)', () => {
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

  it('boots against WireMock, checking the Exchange product once', async () => {
    expect(await wiremock.countRequests(exchangeProductCalls)).toBe(1);
  });

  it('SSE controller emits the newest recorded candle as a MessageEvent', async () => {
    const event = await firstValueFrom(sse.ethUsdCandles());

    expect(event).toMatchObject({ type: 'message', id: 0, retry: 0 });
    expect(event.data).toEqual(toCandle(NEWEST));
    expect(await wiremock.countRequests(ethUsdCandlePolls)).toBe(1);
  });

  it('requests a bucket-aligned start/end window instead of the cached default', async () => {
    const before = Date.now();
    await firstValueFrom(sse.ethUsdCandles());
    const [poll] = await wiremock.findRequests(ethUsdCandlePolls);

    const query = new URL(poll.url, wiremock.rpcUrl).searchParams;
    const start = Date.parse(query.get('start') ?? '');
    const end = Date.parse(query.get('end') ?? '');
    expect(query.get('granularity')).toBe('60');
    expect(start % 60_000).toBe(0);
    expect(end).toBeGreaterThanOrEqual(before);
    expect(end - start).toBeGreaterThan(4 * 60_000);
    expect(end - start).toBeLessThanOrEqual(5 * 60_000);
  });

  it(`GET ${SSE_PATH} streams text/event-stream frames over HTTP`, async () => {
    const { contentType, frames } = await readSseFrames(await listenUrl(), 1);

    expect(contentType).toContain('text/event-stream');
    expect(frames[0].id).toBe('0');
    expect(JSON.parse(frames[0].data)).toEqual(toCandle(NEWEST));
  });

  it('shares one Coinbase poll between concurrent HTTP clients', async () => {
    const url = await listenUrl();
    const [a, b] = await Promise.all([
      readSseFrames(url, 1),
      readSseFrames(url, 1),
    ]);

    expect(a.frames[0].data).toBe(b.frames[0].data);
    expect(await wiremock.countRequests(ethUsdCandlePolls)).toBe(1);
  });

  it(
    're-emits the forming candle as it updates, then the next bucket',
    async () => {
      await addStubs(
        wiremock,
        ...requestSequence(
          ethUsdCandlePolls,
          'forming-candle',
          candles(NEWEST),
          candles(NEWEST), // unchanged -> suppressed
          candles(updated(NEWEST[4] + 1, NEWEST[5] + 5)),
          candles(nextBucket(NEWEST[4] + 2), NEWEST),
        ),
      );

      const events = await firstValueFrom(
        sse.ethUsdCandles().pipe(take(3), toArray()),
      );

      expect(events.map((e) => [idOf(e), e.data.start, e.data.close])).toEqual([
        [0, toCandle(NEWEST).start, NEWEST[4]],
        [1, toCandle(NEWEST).start, NEWEST[4] + 1], // poll 2 was unchanged: no event
        [2, toCandle(nextBucket(0)).start, NEWEST[4] + 2],
      ]);
      expect(events[1].data.volume).toBe(NEWEST[5] + 5);
      expect(await wiremock.countRequests(ethUsdCandlePolls)).toBe(4);
    },
    CANDLE_POLL_INTERVAL_MS * 5,
  );

  it(
    'skips failed and empty candle polls and keeps the stream open',
    async () => {
      await addStubs(
        wiremock,
        ...requestSequence(
          ethUsdCandlePolls,
          'outage',
          { status: 503 },
          candles(), // [] -> no candle to emit
          candles(NEWEST),
        ),
      );

      const event = await firstValueFrom(sse.ethUsdCandles());

      expect(idOf(event)).toBe(0); // ids count events sent, not polls
      expect(event.data).toEqual(toCandle(NEWEST));
      expect(await wiremock.countRequests(ethUsdCandlePolls)).toBe(3);
    },
    CANDLE_POLL_INTERVAL_MS * 4,
  );

  it('keeps the SSE connection open while every candle poll fails', async () => {
    await addStubs(wiremock, stubReturns(ethUsdCandlePolls, { status: 500 }));
    const url = await listenUrl();

    await expect(readSseFrames(url, 1, 2_000)).rejects.toThrow();
    expect(
      await wiremock.countRequests(ethUsdCandlePolls),
    ).toBeGreaterThanOrEqual(1);
  });
});

import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { firstValueFrom, take, toArray } from 'rxjs';

import {
  CandleTuple,
  CoinbaseExchangeSdkService,
} from '../coinbaseexchangesdk/coinbase.exchange.sdk.service';
import { CoinbaseSdkService } from '../coinbasesdk/coinbase.sdk.service';
import { candleWindow, CoinbaseService } from './coinbase.service';
import CoinbaseSseController from './coinbase.sse.controller';

const product = (price: string) => ({
  product_id: 'ETH-USDC',
  base_currency_id: 'ETH',
  quote_currency_id: 'USDC',
  price,
  price_percentage_change_24h: '1.5',
});

/** `[time, low, high, open, close, volume]`, `time` in epoch seconds. */
const candle = (time: number, close: number, volume = 10): CandleTuple => [
  time,
  1640,
  1660,
  1650,
  close,
  volume,
];

const T0 = 1796006040; // 2026-11-30T02:34:00Z

const idOf = (event: MessageEvent<unknown>): number =>
  (event as unknown as { id: number }).id;

describe('CoinbaseSseController', () => {
  let controller: CoinbaseSseController;
  let getPublicProduct: jest.Mock;
  let getProductCandles: jest.Mock;
  let config: Record<string, string>;

  async function compile() {
    const moduleRef = await Test.createTestingModule({
      controllers: [CoinbaseSseController],
      providers: [
        CoinbaseService,
        { provide: CoinbaseSdkService, useValue: { getPublicProduct } },
        {
          provide: CoinbaseExchangeSdkService,
          useValue: { getProductCandles },
        },
        { provide: ConfigService, useValue: { get: (k: string) => config[k] } },
      ],
    }).compile();
    controller = moduleRef.get(CoinbaseSseController);
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    getPublicProduct = jest.fn();
    getProductCandles = jest.fn();
    config = {};
    await compile();
  });

  afterEach(() => jest.useRealTimers());

  it('emits ETH/USDC PriceUpdate events, skipping unchanged prices and failed polls', async () => {
    getPublicProduct
      .mockResolvedValueOnce(product('1650.00'))
      .mockResolvedValueOnce(product('1650.00')) // duplicate -> skipped
      .mockRejectedValueOnce(new Error('503')) // failed poll -> skipped
      .mockResolvedValueOnce(product('1651.25'));

    const events = firstValueFrom(
      controller.ethUsdcPrice().pipe(take(2), toArray()),
    );
    await jest.advanceTimersByTimeAsync(5000 * 3);
    const [first, second] = await events;

    expect(getPublicProduct).toHaveBeenCalledWith('ETH-USDC');
    expect(first.data).toEqual({
      source: 'coinbase',
      pair: 'ETH/USDC',
      baseToken: 'ETH',
      quoteToken: 'USDC',
      price: '1650.00',
      timestamp: expect.any(String) as string,
      blockNumber: null,
      detail: {
        productId: 'ETH-USDC',
        baseCurrency: 'ETH',
        quoteCurrency: 'USDC',
        price: '1650.00',
        priceChangePercent24h: '1.5',
        timestamp: first.data.timestamp,
      },
    });
    expect(second.data.price).toBe('1651.25');
  });

  it('numbers SSE events from 0 and gives every client the same ids', async () => {
    getPublicProduct
      .mockResolvedValueOnce(product('1650.00'))
      .mockResolvedValueOnce(product('1650.00')) // unchanged: not an event
      .mockResolvedValueOnce(product('1651.25'));

    const ids: number[] = [];
    const first = controller
      .ethUsdcPrice()
      .subscribe((event) => ids.push(idOf(event)));
    await jest.advanceTimersByTimeAsync(5000 * 2);
    const late = await firstValueFrom(controller.ethUsdcPrice());

    expect(ids).toEqual([0, 1]);
    expect(idOf(late)).toBe(1); // the replayed event keeps its id
    first.unsubscribe();
  });

  it('shares one poll between clients and replays the latest price to late joiners', async () => {
    getPublicProduct.mockResolvedValue(product('1650.00'));

    const first = firstValueFrom(controller.ethUsdcPrice());
    const second = firstValueFrom(controller.ethUsdcPrice());
    await jest.advanceTimersByTimeAsync(0);

    expect((await first).data.price).toBe('1650.00');
    expect((await second).data.price).toBe('1650.00');
    expect(getPublicProduct).toHaveBeenCalledTimes(1);
  });

  it('emits the newest candle as a mapped Candle DTO', async () => {
    getProductCandles.mockResolvedValue([
      candle(T0, 1655),
      candle(T0 - 60, 1650),
    ]);

    const event = firstValueFrom(controller.ethUsdCandles());
    await jest.advanceTimersByTimeAsync(0);

    expect(getProductCandles).toHaveBeenCalledWith('ETH-USD', 60, {
      start: expect.any(String) as string,
      end: expect.any(String) as string,
    });
    expect((await event).data).toEqual({
      productId: 'ETH-USD',
      granularity: 60,
      start: '2026-11-30T02:34:00.000Z',
      open: 1650,
      high: 1660,
      low: 1640,
      close: 1655,
      volume: 10,
    });
  });

  it('re-emits a forming candle when it changes, skipping unchanged and empty polls', async () => {
    getProductCandles
      .mockResolvedValueOnce([candle(T0, 1655)])
      .mockResolvedValueOnce([candle(T0, 1655)]) // unchanged -> skipped
      .mockResolvedValueOnce([]) // no candles -> skipped
      .mockResolvedValueOnce([candle(T0, 1656, 12)]) // same bucket, updated
      .mockResolvedValueOnce([candle(T0 + 60, 1657)]); // next bucket

    const events = firstValueFrom(
      controller.ethUsdCandles().pipe(take(3), toArray()),
    );
    await jest.advanceTimersByTimeAsync(5000 * 4);

    expect((await events).map(({ data }) => [data.start, data.close])).toEqual([
      ['2026-11-30T02:34:00.000Z', 1655],
      ['2026-11-30T02:34:00.000Z', 1656],
      ['2026-11-30T02:35:00.000Z', 1657],
    ]);
  });

  it('reads candle product and granularity from config', async () => {
    config = {
      COINBASE_CANDLE_PRODUCT_ID: 'BTC-USD',
      COINBASE_CANDLE_GRANULARITY: '300',
    };
    await compile();
    getProductCandles.mockResolvedValue([candle(T0, 1655)]);

    const event = firstValueFrom(controller.ethUsdCandles());
    await jest.advanceTimersByTimeAsync(0);

    expect(getProductCandles).toHaveBeenCalledWith(
      'BTC-USD',
      300,
      expect.anything(),
    );
    expect((await event).data.granularity).toBe(300);
  });

  it('rejects a granularity the Exchange API does not support', async () => {
    config = { COINBASE_CANDLE_GRANULARITY: '120' };
    await expect(compile()).rejects.toThrow(
      'COINBASE_CANDLE_GRANULARITY must be one of 60, 300, 900, 3600, 21600, 86400; got "120"',
    );
  });

  it('requests a fresh window: the last 5 buckets, ending now', async () => {
    jest.setSystemTime(new Date('2026-11-30T02:45:46.500Z'));
    getProductCandles.mockResolvedValue([candle(T0, 1655)]);

    const event = firstValueFrom(controller.ethUsdCandles());
    await jest.advanceTimersByTimeAsync(0);
    await event;

    expect(getProductCandles).toHaveBeenLastCalledWith('ETH-USD', 60, {
      start: '2026-11-30T02:41:00.000Z', // bucket-aligned: 02:45 forming + 4 closed
      end: '2026-11-30T02:45:46.500Z',
    });
  });
});

describe('candleWindow', () => {
  const now = Date.parse('2026-11-30T02:45:46.500Z');

  it('aligns start to the granularity and spans the given number of buckets', () => {
    expect(candleWindow(60, now)).toEqual({
      start: '2026-11-30T02:41:00.000Z',
      end: '2026-11-30T02:45:46.500Z',
    });
    expect(candleWindow(300, now, 2)).toEqual({
      start: '2026-11-30T02:40:00.000Z',
      end: '2026-11-30T02:45:46.500Z',
    });
    expect(candleWindow(3600, now, 1).start).toBe('2026-11-30T02:00:00.000Z');
  });

  it('changes end on every call, so each poll is a new CDN cache key', () => {
    expect(candleWindow(60, now).end).not.toBe(
      candleWindow(60, now + 5000).end,
    );
  });
});

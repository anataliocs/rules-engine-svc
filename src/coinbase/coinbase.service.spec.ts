import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { firstValueFrom, take, toArray } from 'rxjs';

import { CoinbaseExchangeSdkService } from '../coinbaseexchangesdk/coinbase.exchange.sdk.service';
import { CoinbaseSdkService } from '../coinbasesdk/coinbase.sdk.service';
import { CoinbaseService, PRICE_POLL_INTERVAL_MS } from './coinbase.service';
import CoinbaseSseController from './coinbase.sse.controller';

const product = (
  price: string,
  base_currency_id = 'ETH',
  quote_currency_id = 'USDC',
) => ({
  product_id: `${base_currency_id}-${quote_currency_id}`,
  base_currency_id,
  quote_currency_id,
  price,
  price_percentage_change_24h: '1.5',
});

/** `CoinbaseService` consumed directly, as a non-SSE service would. */
describe('CoinbaseService', () => {
  let service: CoinbaseService;
  let controller: CoinbaseSseController;
  let getPublicProduct: jest.Mock;
  let config: Record<string, string>;

  async function compile() {
    const moduleRef = await Test.createTestingModule({
      controllers: [CoinbaseSseController],
      providers: [
        CoinbaseService,
        { provide: CoinbaseSdkService, useValue: { getPublicProduct } },
        { provide: CoinbaseExchangeSdkService, useValue: {} },
        { provide: ConfigService, useValue: { get: (k: string) => config[k] } },
      ],
    }).compile();
    service = moduleRef.get(CoinbaseService);
    controller = moduleRef.get(CoinbaseSseController);
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    getPublicProduct = jest.fn();
    config = {};
    await compile();
  });

  afterEach(() => jest.useRealTimers());

  it('streams the price as a plain ETH/USDC PriceUpdate, with no SSE wrapping', async () => {
    jest.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
    getPublicProduct.mockResolvedValue(product('1650.00'));

    const update = firstValueFrom(service.ethUsdcPrice$);
    await jest.advanceTimersByTimeAsync(0);

    expect(await update).toEqual({
      source: 'coinbase',
      pair: 'ETH/USDC',
      baseToken: 'ETH',
      quoteToken: 'USDC',
      price: '1650.00',
      timestamp: '2026-12-01T00:00:00.000Z',
      blockNumber: null,
      detail: {
        productId: 'ETH-USDC',
        baseCurrency: 'ETH',
        quoteCurrency: 'USDC',
        price: '1650.00',
        priceChangePercent24h: '1.5',
        timestamp: '2026-12-01T00:00:00.000Z',
      },
    });
  });

  it('skips a poll in which Coinbase reports a pair other than ETH/USDC', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    getPublicProduct
      .mockResolvedValueOnce(product('1650.00'))
      .mockResolvedValueOnce(product('1.00', 'USDT', 'USDC'))
      .mockResolvedValueOnce(product('1651.00', 'ETH', 'USD'))
      .mockResolvedValueOnce(product('1652.00'));

    const updates = firstValueFrom(
      service.ethUsdcPrice$.pipe(take(2), toArray()),
    );
    await jest.advanceTimersByTimeAsync(PRICE_POLL_INTERVAL_MS * 3);

    expect((await updates).map((u) => u.price)).toEqual(['1650.00', '1652.00']);
    expect(warn).toHaveBeenCalledWith(
      'Poll 1 failed: coinbase priced USDT/USDC, expected ETH/USDC',
    );
    expect(warn).toHaveBeenCalledWith(
      'Poll 2 failed: coinbase priced ETH/USD, expected ETH/USDC',
    );
    warn.mockRestore();
  });

  it('shares one poll between the SSE endpoint and other consumers', async () => {
    getPublicProduct.mockResolvedValue(product('1650.00'));

    const sse = controller.ethUsdcPrice().subscribe();
    const direct = service.ethUsdcPrice$.subscribe();
    await jest.advanceTimersByTimeAsync(PRICE_POLL_INTERVAL_MS * 2);

    expect(getPublicProduct).toHaveBeenCalledTimes(3); // t = 0, 5 s, 10 s
    sse.unsubscribe();
    await jest.advanceTimersByTimeAsync(PRICE_POLL_INTERVAL_MS);
    expect(getPublicProduct).toHaveBeenCalledTimes(4); // still polling for `direct`
    direct.unsubscribe();
    await jest.advanceTimersByTimeAsync(PRICE_POLL_INTERVAL_MS * 2);
    expect(getPublicProduct).toHaveBeenCalledTimes(4); // stopped with the last consumer
  });

  it.each([undefined, '', 'ETH-USDC'])(
    'reads ETH-USDC when COINBASE_PRODUCT_ID is %p',
    async (productId) => {
      config =
        productId === undefined ? {} : { COINBASE_PRODUCT_ID: productId };
      await compile();
      getPublicProduct.mockResolvedValue(product('1650.00'));

      const update = firstValueFrom(service.ethUsdcPrice$);
      await jest.advanceTimersByTimeAsync(0);
      await update;

      expect(service.productId).toBe('ETH-USDC');
      expect(getPublicProduct).toHaveBeenCalledWith('ETH-USDC');
    },
  );

  it.each(['BTC-USD', 'ETH-USD', 'eth-usdc'])(
    'refuses to start when COINBASE_PRODUCT_ID is %s',
    async (productId) => {
      config = { COINBASE_PRODUCT_ID: productId };
      await expect(compile()).rejects.toThrow(
        `COINBASE_PRODUCT_ID must be ETH-USDC (every price feed prices ETH/USDC); got "${productId}"`,
      );
    },
  );
});

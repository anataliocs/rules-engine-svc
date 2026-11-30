import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom, take, toArray } from 'rxjs';
import { CoinbaseSdkService } from '../coinbasesdk/coinbase.sdk.service';
import { CoinbaseService } from './coinbase.service';
import CoinbaseSseController from './coinbase.sse.controller';

const product = (price: string) => ({
  product_id: 'ETH-USDC',
  base_currency_id: 'ETH',
  quote_currency_id: 'USDC',
  price,
  price_percentage_change_24h: '1.5',
});

describe('CoinbaseSseController', () => {
  let controller: CoinbaseSseController;
  let getPublicProduct: jest.Mock;

  beforeEach(async () => {
    jest.useFakeTimers();
    getPublicProduct = jest.fn();
    const moduleRef = await Test.createTestingModule({
      controllers: [CoinbaseSseController],
      providers: [
        CoinbaseService,
        { provide: CoinbaseSdkService, useValue: { getPublicProduct } },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    controller = moduleRef.get(CoinbaseSseController);
  });

  afterEach(() => jest.useRealTimers());

  it('emits mapped TokenPrice events, skipping unchanged prices and failed polls', async () => {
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
    expect(first.data).toMatchObject({
      productId: 'ETH-USDC',
      baseCurrency: 'ETH',
      quoteCurrency: 'USDC',
      price: '1650.00',
      priceChangePercent24h: '1.5',
    });
    expect(second.data.price).toBe('1651.25');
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
});

import { Injectable } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { filter, firstValueFrom, map, merge, Observable, scan } from 'rxjs';

import { CoinbaseModule } from './coinbase/coinbase.module';
import { CoinbaseService } from './coinbase/coinbase.service';
import { CoinbasePriceUpdate } from './coinbase/dto/token-price';
import { CoinbaseExchangeSdkService } from './coinbaseexchangesdk/coinbase.exchange.sdk.service';
import { CoinbaseSdkService } from './coinbasesdk/coinbase.sdk.service';
import { PriceSource, PriceUpdate } from './common/dto/price-update';
import { BLOCK, FakeEthersSdk } from './ethers/__fixtures__/fake-ethers-sdk';
import {
  UniswapV2PriceUpdate,
  UniswapV3PriceUpdate,
  UniswapV4PriceUpdate,
} from './ethers/dto/price-updates';
import { EthersModule } from './ethers/ethers.module';
import { EthersService } from './ethers/ethers.service';
import { EthersSdkService } from './etherssdk/ethers.sdk.service';

const byText = (a: string, b: string) => a.localeCompare(b);

type EthUsdcPriceUpdate =
  | CoinbasePriceUpdate
  | UniswapV2PriceUpdate
  | UniswapV3PriceUpdate
  | UniswapV4PriceUpdate;

/**
 * A consumer outside the price modules, with no SSE: it injects both
 * services and merges every feed into one stream.
 */
@Injectable()
class EthUsdcPriceFeeds {
  readonly all$: Observable<EthUsdcPriceUpdate>;

  constructor(coinbase: CoinbaseService, ethers: EthersService) {
    this.all$ = merge(
      coinbase.ethUsdcPrice$,
      ethers.ethUsdcV2Price$,
      ethers.ethUsdcV3Price$,
      ethers.ethUsdcV4Price$,
    );
  }
}

/** What identifies each source's price, read through its typed `detail`. */
function origin(update: EthUsdcPriceUpdate): string {
  switch (update.source) {
    case 'coinbase':
      return update.detail.productId;
    case 'uniswap-v2':
      return update.detail.pair;
    case 'uniswap-v3':
      return update.detail.pool;
    case 'uniswap-v4':
      return update.detail.poolId;
  }
}

describe('Price feeds consumed in aggregate', () => {
  let feeds: EthUsdcPriceFeeds;
  let sdk: FakeEthersSdk;

  beforeEach(async () => {
    jest.useFakeTimers();
    sdk = new FakeEthersSdk();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        CoinbaseModule,
        EthersModule,
      ],
      providers: [EthUsdcPriceFeeds],
    })
      .overrideProvider(CoinbaseSdkService)
      .useValue({
        getPublicProduct: () =>
          Promise.resolve({
            product_id: 'ETH-USDC',
            base_currency_id: 'ETH',
            quote_currency_id: 'USDC',
            price: '1668.01',
            price_percentage_change_24h: '1.5',
          }),
      })
      .overrideProvider(CoinbaseExchangeSdkService)
      .useValue({})
      .overrideProvider(EthersSdkService)
      .useValue(sdk)
      .compile();
    await moduleRef.init();
    feeds = moduleRef.get(EthUsdcPriceFeeds);
  });

  afterEach(() => jest.useRealTimers());

  it('merges every source into one stream of ETH/USDC PriceUpdates', async () => {
    const latest = firstValueFrom(
      feeds.all$.pipe(
        scan(
          (bySource, update) => bySource.set(update.source, update),
          new Map<PriceSource, EthUsdcPriceUpdate>(),
        ),
        filter((bySource) => bySource.size === 4),
        map((bySource) => [...bySource.values()]),
      ),
    );
    await jest.advanceTimersByTimeAsync(0);
    const updates = await latest;

    expect(updates.map((u) => u.source).sort(byText)).toEqual([
      'coinbase',
      'uniswap-v2',
      'uniswap-v3',
      'uniswap-v4',
    ]);
    for (const update of updates as PriceUpdate[]) {
      expect(update).toMatchObject({
        pair: 'ETH/USDC',
        baseToken: 'ETH',
        quoteToken: 'USDC',
      });
      expect(Number(update.price)).toBeGreaterThan(1000);
      expect(Number(update.price)).toBeLessThan(3000);
      expect(Date.parse(update.timestamp)).not.toBeNaN();
    }
    const bySource = Object.fromEntries(updates.map((u) => [u.source, u]));
    expect(bySource['coinbase'].blockNumber).toBeNull();
    expect(bySource['uniswap-v2'].blockNumber).toBe(BLOCK);
    expect(updates.map(origin).sort(byText)).toEqual(
      ['ETH-USDC', sdk.pairAddress, sdk.v3PoolAddress, sdk.v4Pool.id].sort(
        byText,
      ),
    );
  });
});

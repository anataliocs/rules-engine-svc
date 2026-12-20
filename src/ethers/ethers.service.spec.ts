import { Test } from '@nestjs/testing';
import { firstValueFrom, take, toArray } from 'rxjs';

import { EthersSdkService } from '../etherssdk/ethers.sdk.service';
import {
  BLOCK,
  FakeEthersSdk,
  usdc,
  V3,
  V4,
  weth,
} from './__fixtures__/fake-ethers-sdk';
import {
  EthersService,
  SPOT_PRICE_RETRY_BASE_MS,
  UNISWAP_V2_USDC_WETH_PAIR,
  UNISWAP_V3_USDC_WETH_POOL,
} from './ethers.service';
import EthersSseController from './ethers.sse.controller';

/** `EthersService` consumed directly, as a non-SSE service would. */
describe('EthersService price streams', () => {
  let service: EthersService;
  let controller: EthersSseController;
  let sdk: FakeEthersSdk;

  beforeEach(async () => {
    jest.useFakeTimers();
    sdk = new FakeEthersSdk();
    const moduleRef = await Test.createTestingModule({
      controllers: [EthersSseController],
      providers: [EthersService, { provide: EthersSdkService, useValue: sdk }],
    }).compile();
    await moduleRef.init();
    service = moduleRef.get(EthersService);
    controller = moduleRef.get(EthersSseController);
  });

  afterEach(() => jest.useRealTimers());

  describe('emit the common ETH/USDC PriceUpdate shape', () => {
    it('Uniswap V2: WETH reported as ETH, the pair DTO as detail', async () => {
      const update = await firstValueFrom(service.ethUsdcV2Price$);

      expect(update).toMatchObject({
        source: 'uniswap-v2',
        pair: 'ETH/USDC',
        baseToken: 'ETH',
        quoteToken: 'USDC',
        price: '1667.135151',
        blockNumber: BLOCK,
        detail: {
          pair: UNISWAP_V2_USDC_WETH_PAIR,
          baseToken: 'WETH',
          source: 'getReserves',
          price: '1667.135151',
        },
      });
      expect(update.timestamp).toBe(update.detail.timestamp);
      expect(update.detail.quotes.length).toBeGreaterThan(0);
    });

    it('Uniswap V3: WETH reported as ETH, the pool DTO as detail', async () => {
      const update = await firstValueFrom(service.ethUsdcV3Price$);

      expect(update).toMatchObject({
        source: 'uniswap-v3',
        pair: 'ETH/USDC',
        baseToken: 'ETH',
        quoteToken: 'USDC',
        price: update.detail.price,
        blockNumber: BLOCK,
        detail: {
          pool: UNISWAP_V3_USDC_WETH_POOL,
          baseToken: 'WETH',
          sqrtPriceX96: V3.state.sqrtPriceX96,
        },
      });
      expect(Number(update.price)).toBeGreaterThan(0);
    });

    it('Uniswap V4: native ETH, the pool DTO as detail', async () => {
      const update = await firstValueFrom(service.ethUsdcV4Price$);

      expect(update).toMatchObject({
        source: 'uniswap-v4',
        pair: 'ETH/USDC',
        baseToken: 'ETH',
        quoteToken: 'USDC',
        price: update.detail.price,
        blockNumber: BLOCK,
        detail: { poolId: V4.poolId, baseToken: 'ETH' },
      });
      expect(Number(update.price)).toBeGreaterThan(0);
    });

    it('carries the block of each on-chain update', async () => {
      const updates = firstValueFrom(
        service.ethUsdcV2Price$.pipe(take(2), toArray()),
      );
      await jest.advanceTimersByTimeAsync(0);

      sdk.sync(usdc(2000), weth(1), { blockNumber: BLOCK + 7 });

      expect(
        (await updates).map(({ price, blockNumber }) => [price, blockNumber]),
      ).toEqual([
        ['1667.135151', BLOCK],
        ['2000.000000', BLOCK + 7],
      ]);
    });
  });

  it('detects changes without the SSE layer: unchanged reserves are not re-emitted', async () => {
    const prices: string[] = [];
    const sub = service.ethUsdcV2Price$.subscribe((u) => prices.push(u.price));
    await jest.advanceTimersByTimeAsync(0);

    sdk.sync(usdc(2000), weth(1), { blockNumber: BLOCK + 1 });
    sdk.sync(usdc(2000), weth(1), { blockNumber: BLOCK + 2 }); // unchanged
    await jest.advanceTimersByTimeAsync(0);

    expect(prices).toEqual(['1667.135151', '2000.000000']);
    sub.unsubscribe();
  });

  it('resubscribes after a disconnect without the SSE layer', async () => {
    const sources: string[] = [];
    const sub = service.ethUsdcV2Price$.subscribe((u) =>
      sources.push(`${u.detail.source}:${u.price}`),
    );
    await jest.advanceTimersByTimeAsync(0);

    sdk.disconnect();
    sdk.getReserves.mockResolvedValue({
      reserve0: usdc(2000),
      reserve1: weth(1),
      blockTimestampLast: 0,
    });
    await jest.advanceTimersByTimeAsync(SPOT_PRICE_RETRY_BASE_MS);

    expect(sdk.onSync).toHaveBeenCalledTimes(2);
    expect(sources).toEqual([
      'getReserves:1667.135151',
      'getReserves:2000.000000',
    ]);
    sub.unsubscribe();
  });

  it('shares one on-chain subscription between the SSE endpoint and other consumers', async () => {
    const direct: string[] = [];
    const sse: string[] = [];
    const a = service.ethUsdcV2Price$.subscribe((u) => direct.push(u.price));
    const b = controller
      .ethUsdcPrice()
      .subscribe(({ data }) => sse.push(data.price));
    await jest.advanceTimersByTimeAsync(0);

    sdk.sync(usdc(2000), weth(1));
    await jest.advanceTimersByTimeAsync(0);

    expect(sdk.onSync).toHaveBeenCalledTimes(1);
    expect(sdk.getReserves).toHaveBeenCalledTimes(1);
    expect(direct).toEqual(['1667.135151', '2000.000000']);
    expect(sse).toEqual(direct);

    b.unsubscribe();
    expect(sdk.listeners.size).toBe(1); // still live for the other consumer
    a.unsubscribe();
    expect(sdk.listeners.size).toBe(0);
  });
});

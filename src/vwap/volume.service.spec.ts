import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { firstValueFrom, Observable, take, toArray } from 'rxjs';

import { CoinbaseService } from '../coinbase/coinbase.service';
import { CoinbaseExchangeSdkService } from '../coinbaseexchangesdk/coinbase.exchange.sdk.service';
import { CoinbaseSdkService } from '../coinbasesdk/coinbase.sdk.service';
import {
  BLOCK,
  FakeEthersSdk,
  V3,
} from '../ethers/__fixtures__/fake-ethers-sdk';
import {
  EthersService,
  SPOT_PRICE_RETRY_BASE_MS,
} from '../ethers/ethers.service';
import { EthersSdkService } from '../etherssdk/ethers.sdk.service';
import { VolumeTick } from './dto/volume-tick';
import { vwap } from './volume-math';
import { VOLUME_POLL_INTERVAL_MS, VolumeService } from './volume.service';
import { VwapService } from './vwap.service';
import VwapSseController from './vwap.sse.controller';

const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const eth = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;

/** An Advanced Trade candle: `start` in UNIX seconds, values as strings. */
const apiCandle = (minute: number, volume: string, close = '2000.00') => ({
  start: String(Date.UTC(2026, 11, 1, 0, minute) / 1000),
  low: close,
  high: close,
  open: close,
  close,
  volume,
});

const idOf = (event: MessageEvent<unknown>): number =>
  (event as unknown as { id: number }).id;

describe('VolumeService', () => {
  let service: VolumeService;
  let ethers: EthersService;
  let controller: VwapSseController;
  let sdk: FakeEthersSdk;
  let getPublicProductCandles: jest.Mock;

  beforeEach(async () => {
    jest.useFakeTimers();
    sdk = new FakeEthersSdk();
    getPublicProductCandles = jest.fn();
    const moduleRef = await Test.createTestingModule({
      controllers: [VwapSseController],
      providers: [
        VolumeService,
        VwapService,
        CoinbaseService,
        EthersService,
        { provide: EthersSdkService, useValue: sdk },
        { provide: CoinbaseSdkService, useValue: { getPublicProductCandles } },
        { provide: CoinbaseExchangeSdkService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    await moduleRef.init();
    service = moduleRef.get(VolumeService);
    ethers = moduleRef.get(EthersService);
    controller = moduleRef.get(VwapSseController);
  });

  afterEach(() => jest.useRealTimers());

  /** Subscribes to `stream$` and collects what it emits. */
  async function collect(stream$: Observable<VolumeTick>) {
    const ticks: VolumeTick[] = [];
    const sub = stream$.subscribe((t) => ticks.push(t));
    await jest.advanceTimersByTimeAsync(0); // listeners registered
    return { ticks, stop: () => sub.unsubscribe() };
  }

  describe('Uniswap V2', () => {
    it("counts a Swap's USDC and WETH, in plus out", async () => {
      const { ticks, stop } = await collect(service.uniswapV2Volume$);

      sdk.v2Swap(
        { amount0In: usdc(2000), amount1Out: eth(1) },
        { blockNumber: BLOCK + 1, transactionHash: '0xbuy', logIndex: 4 },
      );
      stop();

      expect(ticks).toEqual([
        {
          source: 'uniswap-v2',
          pair: 'ETH/USDC',
          event: 'Swap',
          baseVolume: '1.000000000000000000',
          quoteVolume: '2000.000000',
          price: '2000.000000',
          estimated: false,
          blockNumber: BLOCK + 1,
          transactionHash: '0xbuy',
          logIndex: 4,
          candleStart: null,
          timestamp: expect.any(String) as string,
        },
      ]);
    });

    it('gives Mint and Burn a volume of 0', async () => {
      const { ticks, stop } = await collect(service.uniswapV2Volume$);

      sdk.v2Liquidity('Mint');
      sdk.v2Liquidity('Burn');
      stop();

      expect(ticks.map((t) => [t.event, t.baseVolume, t.price])).toEqual([
        ['Mint', '0.000000000000000000', null],
        ['Burn', '0.000000000000000000', null],
      ]);
      expect(ticks.every((t) => t.quoteVolume === '0.000000')).toBe(true);
    });
  });

  describe('Uniswap V3', () => {
    it("takes USDC from amount0 (the pool's token0), as an absolute value", async () => {
      const { ticks, stop } = await collect(service.uniswapV3Volume$);

      sdk.swap({ amount0: usdc(2000), amount1: -eth(1) }); // a buy
      sdk.swap({ amount0: -usdc(1990), amount1: eth(1) }); // a sell
      sdk.burn();
      stop();

      expect(
        ticks.map((t) => [t.event, t.baseVolume, t.quoteVolume, t.price]),
      ).toEqual([
        ['Swap', '1.000000000000000000', '2000.000000', '2000.000000'],
        ['Swap', '1.000000000000000000', '1990.000000', '1990.000000'],
        ['Burn', '0.000000000000000000', '0.000000', null],
      ]);
    });
  });

  describe('Uniswap V4', () => {
    it('takes USDC from amount1 (ETH is currency0); liquidity and fee events weigh 0', async () => {
      const { ticks, stop } = await collect(service.uniswapV4Volume$);

      sdk.v4Swap({ amount0: eth(0.5), amount1: -usdc(1000) });
      sdk.v4Change({ event: 'ModifyLiquidity', liquidityDelta: 10n ** 15n });
      sdk.v4Change({ event: 'ProtocolFeeUpdated', protocolFee: 0 });
      stop();

      expect(ticks.map((t) => [t.event, t.baseVolume, t.quoteVolume])).toEqual([
        ['Swap', '0.500000000000000000', '1000.000000'],
        ['ModifyLiquidity', '0.000000000000000000', '0.000000'],
        ['ProtocolFeeUpdated', '0.000000000000000000', '0.000000'],
      ]);
    });
  });

  it('counts every trade, even two identical ones, and their VWAP is Σ USDC / Σ ETH', async () => {
    const { ticks, stop } = await collect(service.uniswapV3Volume$);

    sdk.swap({ amount0: usdc(2000), amount1: -eth(1) });
    sdk.swap({ amount0: usdc(2000), amount1: -eth(1) }); // same again
    sdk.swap({ amount0: -usdc(4200), amount1: eth(2) }); // 2 ETH at 2100
    stop();

    expect(ticks).toHaveLength(3);
    expect(vwap(ticks)).toBe('2050.000000'); // (2000 + 2000 + 4200) / 4
  });

  it('replays nothing: a late consumer gets only the trades after it subscribed', async () => {
    const early = await collect(service.uniswapV2Volume$);
    sdk.v2Swap({ amount0In: usdc(2000), amount1Out: eth(1) });

    const late = await collect(service.uniswapV2Volume$);
    sdk.v2Swap({ amount0In: usdc(4000), amount1Out: eth(2) });
    early.stop();
    late.stop();

    expect(early.ticks.map((t) => t.baseVolume)).toEqual([
      '1.000000000000000000',
      '2.000000000000000000',
    ]);
    expect(late.ticks.map((t) => t.baseVolume)).toEqual([
      '2.000000000000000000',
    ]);
  });

  it('shares one set of listeners, removed once the last consumer leaves', async () => {
    const a = await collect(service.uniswapV2Volume$);
    const b = await collect(service.uniswapV2Volume$);
    expect(sdk.onV2Swap).toHaveBeenCalledTimes(1);
    expect(sdk.v2SwapListeners.size).toBe(1);

    a.stop();
    expect(sdk.v2SwapListeners.size).toBe(1);
    b.stop();
    await jest.advanceTimersByTimeAsync(0);
    expect(sdk.v2SwapListeners.size).toBe(0);
    expect(sdk.v2LiquidityListeners.size).toBe(0);
  });

  it('listens alongside the price stream: one swap reaches both, amounts stay out of prices', async () => {
    const prices: Record<string, unknown>[] = [];
    const priceSub = ethers.ethUsdcV3Price$.subscribe((u) =>
      prices.push(u.detail as unknown as Record<string, unknown>),
    );
    const volume = await collect(service.uniswapV3Volume$);
    await jest.advanceTimersByTimeAsync(0); // the price snapshot
    expect(sdk.swapListeners.size).toBe(2); // price + volume

    // The recorded pool after a small buy: a new price, so a new price update.
    const sqrtPriceX96 = BigInt(V3.quotes[0].sqrtPriceX96After);
    sdk.swap(
      { sqrtPriceX96, amount0: usdc(2000), amount1: -eth(1) },
      { blockNumber: BLOCK + 1 },
    );
    await jest.advanceTimersByTimeAsync(0); // quotes are mapped asynchronously
    volume.stop();
    priceSub.unsubscribe();

    expect(volume.ticks.map((t) => t.quoteVolume)).toEqual(['2000.000000']);
    expect(prices.map((d) => d.source)).toEqual(['slot0', 'Swap']);
    expect(prices[1]).not.toHaveProperty('amount0');
  });

  it('resubscribes after a disconnect, with backoff', async () => {
    const { ticks, stop } = await collect(service.uniswapV4Volume$);

    sdk.disconnect();
    sdk.v4Swap({ amount0: eth(1), amount1: -usdc(2000) }); // missed: no listener
    await jest.advanceTimersByTimeAsync(SPOT_PRICE_RETRY_BASE_MS);
    sdk.v4Swap({ amount0: eth(2), amount1: -usdc(4000) });
    stop();

    expect(sdk.onV4Swap).toHaveBeenCalledTimes(2);
    expect(ticks.map((t) => t.baseVolume)).toEqual(['2.000000000000000000']);
  });

  describe('Coinbase', () => {
    it('polls the ETH-USDC one-minute candles and emits their growth after a baseline', async () => {
      jest.setSystemTime(new Date('2026-12-01T00:02:30.000Z'));
      getPublicProductCandles
        .mockResolvedValueOnce([apiCandle(2, '1.5'), apiCandle(1, '10')])
        .mockResolvedValueOnce([
          apiCandle(2, '2.25', '2010.00'), // +0.75 ETH, last trade 2010
          apiCandle(1, '10'),
        ]);

      const { ticks, stop } = await collect(service.coinbaseVolume$);
      expect(ticks).toEqual([]); // the first poll is the baseline
      await jest.advanceTimersByTimeAsync(VOLUME_POLL_INTERVAL_MS);
      stop();

      // The last 3 one-minute buckets, ending now, in UNIX seconds.
      const now = Date.parse('2026-12-01T00:02:30.000Z') / 1000;
      expect(getPublicProductCandles).toHaveBeenCalledWith(
        'ETH-USDC',
        now - 30 - 120,
        now,
      );
      expect(ticks).toEqual([
        {
          source: 'coinbase',
          pair: 'ETH/USDC',
          event: 'Candle',
          baseVolume: '0.750000000000000000',
          quoteVolume: '1507.500000', // 0.75 ETH × the close, an estimate
          price: '2010.000000',
          estimated: true,
          blockNumber: null,
          transactionHash: null,
          logIndex: null,
          candleStart: '2026-12-01T00:02:00.000Z',
          timestamp: expect.any(String) as string,
        },
      ]);
    });

    it('skips a failed poll and keeps counting from what it saw', async () => {
      const warn = jest
        .spyOn(service['logger'], 'warn')
        .mockImplementation(() => undefined);
      getPublicProductCandles
        .mockResolvedValueOnce([apiCandle(2, '1')])
        .mockRejectedValueOnce(new Error('503'))
        .mockResolvedValueOnce([apiCandle(2, '3')]);

      const { ticks, stop } = await collect(service.coinbaseVolume$);
      await jest.advanceTimersByTimeAsync(VOLUME_POLL_INTERVAL_MS * 2);
      stop();

      expect(warn).toHaveBeenCalledWith('Volume poll 1 failed: 503');
      expect(ticks.map((t) => t.baseVolume)).toEqual(['2.000000000000000000']);
    });

    it('stops polling once the last consumer leaves', async () => {
      getPublicProductCandles.mockResolvedValue([apiCandle(2, '1')]);
      const { stop } = await collect(service.coinbaseVolume$);
      await jest.advanceTimersByTimeAsync(VOLUME_POLL_INTERVAL_MS);
      stop();
      await jest.advanceTimersByTimeAsync(VOLUME_POLL_INTERVAL_MS * 3);

      expect(getPublicProductCandles).toHaveBeenCalledTimes(2);
    });
  });

  it('looks a stream up by source', () => {
    expect(service.volume$('coinbase')).toBe(service.coinbaseVolume$);
    expect(service.volume$('uniswap-v2')).toBe(service.uniswapV2Volume$);
    expect(service.volume$('uniswap-v3')).toBe(service.uniswapV3Volume$);
    expect(service.volume$('uniswap-v4')).toBe(service.uniswapV4Volume$);
  });

  describe('VwapSseController', () => {
    it('serves a source as SSE events numbered from 0, replaying nothing', async () => {
      const first: number[] = [];
      const a = controller
        .volume('uniswap-v2')
        .subscribe((e) => first.push(idOf(e)));
      await jest.advanceTimersByTimeAsync(0);
      sdk.v2Swap({ amount0In: usdc(2000), amount1Out: eth(1) });

      const late: [number, string][] = [];
      const b = controller
        .volume('uniswap-v2')
        .subscribe((e) => late.push([idOf(e), e.data.baseVolume]));
      sdk.v2Swap({ amount0In: usdc(4000), amount1Out: eth(2) });
      a.unsubscribe();
      b.unsubscribe();

      expect(first).toEqual([0, 1]);
      expect(late).toEqual([[1, '2.000000000000000000']]);
    });

    it('answers an unknown source with 404', () => {
      expect(() => controller.volume('binance')).toThrow(NotFoundException);
      expect(() => controller.volume('binance')).toThrow(
        'Unknown source "binance"; expected one of coinbase, uniswap-v2, uniswap-v3, uniswap-v4',
      );
    });

    it('serves each source from its own stream', async () => {
      const events = firstValueFrom(
        controller.volume('uniswap-v4').pipe(take(1), toArray()),
      );
      await jest.advanceTimersByTimeAsync(0);
      sdk.swap({ amount0: usdc(1), amount1: -eth(0.0005) }); // V3: not this one
      sdk.v4Swap({ amount0: eth(1), amount1: -usdc(2000) });

      expect((await events).map((e) => e.data.source)).toEqual(['uniswap-v4']);
    });
  });
});

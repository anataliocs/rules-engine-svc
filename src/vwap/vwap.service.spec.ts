import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';

import { CoinbaseService } from '../coinbase/coinbase.service';
import { CoinbaseExchangeSdkService } from '../coinbaseexchangesdk/coinbase.exchange.sdk.service';
import { CoinbaseSdkService } from '../coinbasesdk/coinbase.sdk.service';
import { FakeEthersSdk } from '../ethers/__fixtures__/fake-ethers-sdk';
import { EthersService } from '../ethers/ethers.service';
import { EthersSdkService } from '../etherssdk/ethers.sdk.service';
import { RollingVwapDto } from './dto/rolling-vwap';
import { RollingVwap } from './rolling-vwap';
import { VOLUME_POLL_INTERVAL_MS, VolumeService } from './volume.service';
import { DEFAULT_VWAP_WINDOW_SECONDS, VwapService } from './vwap.service';
import VwapSseController from './vwap.sse.controller';

const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const eth = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;

const apiCandle = (volume: string, close: string) => ({
  start: String(Date.UTC(2026, 11, 1, 0, 0) / 1000),
  low: close,
  high: close,
  open: close,
  close,
  volume,
});

const idOf = (event: MessageEvent<unknown>): number =>
  (event as unknown as { id: number }).id;

describe('VwapService', () => {
  let service: VwapService;
  let controller: VwapSseController;
  let sdk: FakeEthersSdk;
  let getPublicProductCandles: jest.Mock;
  let config: Record<string, string>;

  async function compile() {
    const moduleRef = await Test.createTestingModule({
      controllers: [VwapSseController],
      providers: [
        VwapService,
        VolumeService,
        CoinbaseService,
        EthersService,
        { provide: EthersSdkService, useValue: sdk },
        { provide: CoinbaseSdkService, useValue: { getPublicProductCandles } },
        { provide: CoinbaseExchangeSdkService, useValue: {} },
        { provide: ConfigService, useValue: { get: (k: string) => config[k] } },
      ],
    }).compile();
    await moduleRef.init();
    service = moduleRef.get(VwapService);
    controller = moduleRef.get(VwapSseController);
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.setSystemTime(Date.parse('2026-12-01T00:00:30.000Z'));
    sdk = new FakeEthersSdk();
    getPublicProductCandles = jest.fn().mockResolvedValue([]);
    config = {};
    await compile();
  });

  afterEach(() => jest.useRealTimers());

  async function watch() {
    const seen: RollingVwap[] = [];
    const sub = service.ethUsdcVwap$.subscribe((v) => seen.push(v));
    await jest.advanceTimersByTimeAsync(0); // every source listening
    return {
      seen,
      last: () => seen[seen.length - 1],
      stop: () => sub.unsubscribe(),
    };
  }

  it('weighs the trades of every source into one bigint price', async () => {
    getPublicProductCandles
      .mockResolvedValueOnce([apiCandle('10', '2000.00')]) // baseline
      .mockResolvedValue([apiCandle('11', '2000.00')]); // +1 ETH at 2000
    const { seen, last, stop } = await watch();

    sdk.v2Swap({ amount0In: usdc(2100), amount1Out: eth(1) }); // 1 ETH at 2100
    sdk.swap({ amount0: -usdc(4400), amount1: eth(2) }); // V3: 2 ETH at 2200
    sdk.v4Swap({ amount0: eth(1), amount1: -usdc(1900) }); // V4: 1 ETH at 1900
    sdk.mint(); // V3 liquidity: no weight
    await jest.advanceTimersByTimeAsync(VOLUME_POLL_INTERVAL_MS); // Coinbase
    stop();

    // (2100 + 4400 + 1900 + 2000) USDC / 5 ETH
    expect(last().price).toBe(usdc(2080));
    expect(last()).toMatchObject({
      baseVolume: eth(5),
      quoteVolume: usdc(10400),
      trades: 4,
      trigger: 'tick',
    });
    expect(last().tick).toMatchObject({ source: 'coinbase', event: 'Candle' });
    expect(
      Object.fromEntries(
        Object.entries(last().sources).map(([s, v]) => [s, v.price]),
      ),
    ).toEqual({
      coinbase: usdc(2000),
      'uniswap-v2': usdc(2100),
      'uniswap-v3': usdc(2200),
      'uniswap-v4': usdc(1900),
    });
    // start, then one per volume tick (the Mint included)
    expect(seen.map((v) => v.trigger)).toEqual([
      'start',
      'tick',
      'tick',
      'tick',
      'tick',
      'tick',
    ]);
  });

  it('drops trades older than the window', async () => {
    config = { VWAP_WINDOW_SECONDS: '60' };
    await compile();
    const { last, stop } = await watch();

    sdk.v2Swap({ amount0In: usdc(1000), amount1Out: eth(1) });
    await jest.advanceTimersByTimeAsync(30_000);
    sdk.v2Swap({ amount0In: usdc(3000), amount1Out: eth(1) });
    expect(last().price).toBe(usdc(2000));

    await jest.advanceTimersByTimeAsync(30_000); // the first trade leaves
    expect(last()).toMatchObject({ trigger: 'expiry', price: usdc(3000) });
    await jest.advanceTimersByTimeAsync(30_000); // and the second
    expect(last()).toMatchObject({ trigger: 'expiry', price: null, trades: 0 });
    stop();
  });

  it('shares one window and one set of listeners, and replays the latest VWAP', async () => {
    const a = await watch();
    sdk.v2Swap({ amount0In: usdc(2000), amount1Out: eth(1) });

    const b = await watch();
    expect(b.seen).toHaveLength(1);
    expect(b.last()).toBe(a.last()); // the same value, replayed
    expect(sdk.onV2Swap).toHaveBeenCalledTimes(1);
    expect(getPublicProductCandles).toHaveBeenCalledTimes(1);

    a.stop();
    b.stop();
    await jest.advanceTimersByTimeAsync(0);
    expect(sdk.v2SwapListeners.size).toBe(0);
  });

  it('reads the window from VWAP_WINDOW_SECONDS, 300 s by default', async () => {
    expect(service.windowMs).toBe(DEFAULT_VWAP_WINDOW_SECONDS * 1000);
    config = { VWAP_WINDOW_SECONDS: '900' };
    await compile();
    expect(service.windowMs).toBe(900_000);
  });

  it.each(['0', '-5', '1.5', 'five', '86401'])(
    'refuses to start when VWAP_WINDOW_SECONDS is %s',
    async (raw) => {
      config = { VWAP_WINDOW_SECONDS: raw };
      await expect(compile()).rejects.toThrow(
        `VWAP_WINDOW_SECONDS must be a whole number of seconds from 1 to 86400; got "${raw}"`,
      );
    },
  );

  describe('over SSE (/vwap/sse/eth-usdc-vwap)', () => {
    it('serves the VWAP as JSON, decimal strings for the bigints', async () => {
      const events: MessageEvent<RollingVwapDto>[] = [];
      const sub = controller.vwap().subscribe((e) => events.push(e));
      await jest.advanceTimersByTimeAsync(0);
      sdk.v4Swap({ amount0: eth(0.5), amount1: -usdc(1000) });
      sub.unsubscribe();

      expect(events.map(idOf)).toEqual([0, 1]);
      const { data } = events[1];
      expect(data).toMatchObject({
        pair: 'ETH/USDC',
        price: '2000.000000',
        baseVolume: '0.500000000000000000',
        quoteVolume: '1000.000000',
        trades: 1,
        windowSeconds: 300,
        windowComplete: false,
        trigger: 'tick',
        tick: { source: 'uniswap-v4', event: 'Swap' },
      });
      expect(data.sources['uniswap-v4'].price).toBe('2000.000000');
      expect(() => JSON.stringify(data)).not.toThrow(); // no bigint left
    });

    it('replays the latest VWAP to a client that connects mid-stream', async () => {
      const a = controller.vwap().subscribe();
      await jest.advanceTimersByTimeAsync(0);
      sdk.v2Swap({ amount0In: usdc(2000), amount1Out: eth(1) });

      const late: MessageEvent<RollingVwapDto>[] = [];
      const b = controller.vwap().subscribe((e) => late.push(e));
      a.unsubscribe();
      b.unsubscribe();

      expect(late.map((e) => [idOf(e), e.data.price])).toEqual([
        [1, '2000.000000'],
      ]);
    });
  });
});

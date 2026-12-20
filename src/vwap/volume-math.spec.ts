import { TradeCandle } from '../coinbase/dto/trade-candle';
import { ETH_USDC, USDC_WETH } from '../ethers/ethers.service';
import {
  CandleVolumeTracker,
  ETH,
  fromRaw,
  swapVolume,
  toRaw,
  USDC,
  v2SwapVolume,
  volumeFields,
  vwap,
} from './volume-math';

const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const eth = (n: number) => BigInt(Math.round(n * 1e6)) * 10n ** 12n;

describe('swapVolume', () => {
  it('V3 USDC/WETH: USDC is amount0, and the sign (direction) is dropped', () => {
    // A buy: 2000 USDC into the pool, 1 WETH out.
    expect(swapVolume(usdc(2000), -eth(1), USDC_WETH)).toEqual({
      base: eth(1),
      quote: usdc(2000),
    });
    // A sell: 1 WETH in, 1990 USDC out.
    expect(swapVolume(-usdc(1990), eth(1), USDC_WETH)).toEqual({
      base: eth(1),
      quote: usdc(1990),
    });
  });

  it('V4 ETH/USDC: USDC is amount1', () => {
    // The swapper's deltas: +1 ETH received, -2000 USDC paid.
    expect(swapVolume(eth(1), -usdc(2000), ETH_USDC)).toEqual({
      base: eth(1),
      quote: usdc(2000),
    });
  });
});

describe('v2SwapVolume', () => {
  it('counts each token in plus out', () => {
    const buy = {
      amount0In: usdc(2000),
      amount1In: 0n,
      amount0Out: 0n,
      amount1Out: eth(1),
    };
    expect(v2SwapVolume(buy, USDC_WETH)).toEqual({
      base: eth(1),
      quote: usdc(2000),
    });
    // A flash swap can send a token both ways: both legs are volume.
    const both = { ...buy, amount0Out: usdc(5) };
    expect(v2SwapVolume(both, USDC_WETH).quote).toBe(usdc(2005));
  });
});

describe('toRaw / fromRaw', () => {
  it('converts decimal strings exactly, dropping digits past the precision', () => {
    expect(toRaw('12.34567891', 8)).toBe(1234567891n);
    expect(toRaw('1667.13', 6)).toBe(1667130000n);
    expect(toRaw('3', 6)).toBe(3000000n);
    expect(toRaw('0.1234567', 6)).toBe(123456n);
    expect(fromRaw(eth(1.5), ETH)).toBe('1.500000000000000000');
    expect(fromRaw(usdc(2000), USDC)).toBe('2000.000000');
  });

  it('refuses anything but a non-negative decimal', () => {
    expect(() => toRaw('-1', 6)).toThrow('Not a non-negative decimal');
    expect(() => toRaw('1e3', 6)).toThrow('Not a non-negative decimal');
  });
});

describe('volumeFields', () => {
  it('gives the average price traded at, or null when nothing traded', () => {
    expect(volumeFields({ base: eth(2), quote: usdc(4001) })).toEqual({
      baseVolume: '2.000000000000000000',
      quoteVolume: '4001.000000',
      price: '2000.500000',
    });
    expect(volumeFields({ base: 0n, quote: 0n }).price).toBeNull();
  });

  it('reports the price an estimate was made at, not the rounded ratio', () => {
    // ⅓ ETH at 1667.19: the quote rounds down to 555.729999 USDC.
    const base = 10n ** 18n / 3n;
    const close = toRaw('1667.19', 6);
    const quote = (base * close) / 10n ** 18n;

    expect(volumeFields({ base, quote }).price).toBe('1667.189997');
    expect(volumeFields({ base, quote }, close)).toEqual({
      baseVolume: '0.333333333333333333',
      quoteVolume: '555.729999',
      price: '1667.190000',
    });
  });
});

describe('vwap', () => {
  it('is Σ USDC / Σ ETH: each trade priced, weighted by the ETH it traded', () => {
    const ticks = [
      volumeFields({ base: eth(1), quote: usdc(2000) }), // 1 ETH at 2000
      volumeFields({ base: eth(3), quote: usdc(6300) }), // 3 ETH at 2100
      volumeFields({ base: 0n, quote: 0n }), // a Mint: weighs nothing
    ];
    // (2000·1 + 2100·3) / 4
    expect(vwap(ticks)).toBe('2075.000000');
  });

  it('differs from weighting prices by USDC volume', () => {
    const ticks = [
      volumeFields({ base: eth(1), quote: usdc(1000) }), // at 1000
      volumeFields({ base: eth(1), quote: usdc(3000) }), // at 3000
    ];
    // Weighted by ETH: (1000 + 3000) / 2 = 2000. Weighted by USDC it would
    // be (1000·1000 + 3000·3000) / 4000 = 2500.
    expect(vwap(ticks)).toBe('2000.000000');
  });

  it('is null when nothing traded', () => {
    expect(vwap([])).toBeNull();
    expect(vwap([volumeFields({ base: 0n, quote: 0n })])).toBeNull();
  });
});

describe('CandleVolumeTracker', () => {
  const candle = (
    minute: number,
    volume: string,
    close = '2000.00',
  ): TradeCandle => ({
    productId: 'ETH-USDC',
    granularity: 60,
    start: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(),
    close,
    volume,
  });
  const bases = (traded: { base: bigint }[]) =>
    traded.map(({ base }) => fromRaw(base, ETH));

  it('takes the first poll as a baseline, then counts the growth per candle', () => {
    const tracker = new CandleVolumeTracker();
    expect(tracker.update([candle(0, '10'), candle(1, '2.5')])).toEqual([]);

    const traded = tracker.update([
      candle(0, '10'), // unchanged
      candle(1, '4', '2100.00'), // grew by 1.5 ETH, last trade 2100
    ]);
    expect(bases(traded)).toEqual(['1.500000000000000000']);
    // The USDC side is an estimate: 1.5 ETH at the close.
    expect(fromRaw(traded[0].quote, USDC)).toBe('3150.000000');
    expect(traded[0].candle.start).toBe(candle(1, '').start);
  });

  it('counts a new bucket whole, and late growth of a closed one', () => {
    const tracker = new CandleVolumeTracker();
    tracker.update([candle(0, '1'), candle(1, '2')]);

    const traded = tracker.update([
      candle(0, '1'),
      candle(1, '2.25'), // final trades of the bucket that just closed
      candle(2, '0.5'), // the new bucket
    ]);
    expect(bases(traded)).toEqual([
      '0.250000000000000000',
      '0.500000000000000000',
    ]);
  });

  it('never counts volume twice: revisions down, or a bucket missing from one poll', () => {
    const tracker = new CandleVolumeTracker();
    tracker.update([candle(0, '1'), candle(1, '2')]);

    expect(tracker.update([candle(0, '1'), candle(1, '1.9')])).toEqual([]);
    expect(tracker.update([candle(0, '1')])).toEqual([]); // bucket 1 missing
    expect(bases(tracker.update([candle(0, '1'), candle(1, '2.1')]))).toEqual([
      '0.100000000000000000', // from the highest seen, 2
    ]);
  });

  it('forgets buckets that left the window', () => {
    const tracker = new CandleVolumeTracker();
    tracker.update([candle(0, '1'), candle(1, '1')]);
    tracker.update([candle(1, '1'), candle(2, '1')]); // bucket 0 forgotten
    // Were bucket 0 still known, this would be 0 new volume; it is not
    // requested again in practice, since the window only moves forward.
    expect(bases(tracker.update([candle(0, '1.5')]))).toEqual([
      '1.500000000000000000',
    ]);
  });
});

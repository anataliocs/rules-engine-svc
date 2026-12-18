import { SourcePrice, toEthUsdcPriceUpdate } from './price-utils';

const reported = (overrides: Partial<SourcePrice> = {}): SourcePrice => ({
  baseToken: 'ETH',
  quoteToken: 'USDC',
  price: '1650.123456',
  timestamp: '2026-12-01T00:00:00.000Z',
  blockNumber: 26531503,
  ...overrides,
});

describe('toEthUsdcPriceUpdate', () => {
  it('wraps the source DTO in the common ETH/USDC shape', () => {
    const detail = { any: 'source-specific field' };

    expect(toEthUsdcPriceUpdate('uniswap-v4', detail, reported())).toEqual({
      source: 'uniswap-v4',
      pair: 'ETH/USDC',
      baseToken: 'ETH',
      quoteToken: 'USDC',
      price: '1650.123456',
      timestamp: '2026-12-01T00:00:00.000Z',
      blockNumber: 26531503,
      detail,
    });
  });

  it('keeps the source DTO as is, not a copy', () => {
    const detail = { quotes: [] };
    const update = toEthUsdcPriceUpdate('uniswap-v2', detail, reported());
    expect(update.detail).toBe(detail);
  });

  it('reports WETH as ETH, since WETH is 1:1 redeemable for ETH', () => {
    const update = toEthUsdcPriceUpdate(
      'uniswap-v3',
      {},
      reported({ baseToken: 'WETH' }),
    );
    expect(update.baseToken).toBe('ETH');
    expect(update.pair).toBe('ETH/USDC');
  });

  it('keeps a null block number for off-chain sources', () => {
    const update = toEthUsdcPriceUpdate(
      'coinbase',
      {},
      reported({ blockNumber: null }),
    );
    expect(update.blockNumber).toBeNull();
  });

  it.each([
    ['another base token', 'BTC', 'USDC'],
    ['another quote token', 'ETH', 'USDT'],
    ['USD instead of USDC', 'ETH', 'USD'],
    ['the inverted pair', 'USDC', 'ETH'],
    ['a lower-case symbol', 'eth', 'usdc'],
  ])('refuses %s', (_, baseToken, quoteToken) => {
    expect(() =>
      toEthUsdcPriceUpdate('coinbase', {}, reported({ baseToken, quoteToken })),
    ).toThrow(`coinbase priced ${baseToken}/${quoteToken}, expected ETH/USDC`);
  });
});

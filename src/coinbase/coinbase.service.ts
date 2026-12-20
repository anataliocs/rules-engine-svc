import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Observable } from 'rxjs';

import {
  CANDLE_GRANULARITIES,
  CandleGranularity,
  CandleWindow,
  CoinbaseExchangeSdkService,
} from '../coinbaseexchangesdk/coinbase.exchange.sdk.service';
import { CoinbaseSdkService } from '../coinbasesdk/coinbase.sdk.service';
import { toEthUsdcPriceUpdate } from '../common/price-utils';
import { sharedPollingStream } from '../common/stream-utils';
import { Candle } from './dto/candle';
import { CoinbasePriceUpdate, TokenPrice } from './dto/token-price';
import { TradeCandle } from './dto/trade-candle';

/** The only product the price feed reads: every price feed prices ETH/USDC. */
export const ETH_USDC_PRODUCT_ID = 'ETH-USDC';
export const DEFAULT_CANDLE_PRODUCT_ID = 'ETH-USD';
export const DEFAULT_CANDLE_GRANULARITY: CandleGranularity = 60;

/** Width of the ETH-USDC trade candles (`_getEthUsdcTradeCandles`), in seconds. */
export const TRADE_CANDLE_GRANULARITY = 60;
/**
 * Trade candles requested per call: the forming one plus 2 closed ones, so
 * late updates to a bucket that just closed are still seen.
 */
export const TRADE_CANDLE_WINDOW_BUCKETS = 3;

export const PRICE_POLL_INTERVAL_MS = 5000;
export const CANDLE_POLL_INTERVAL_MS = 5000;

/**
 * Candle buckets requested per poll: the forming one plus 4 closed ones. A
 * bucket appears a few seconds after it starts, so the window must reach back
 * past the current one. Only the newest candle is emitted.
 */
export const CANDLE_WINDOW_BUCKETS = 5;

/**
 * The `start`/`end` window for the last `buckets` candles of `granularity`
 * seconds, ending `now`. `start` is aligned to a bucket boundary. Because
 * `end` changes on every poll, each request is a new CDN cache key, so
 * Coinbase answers from its origin with fresh data (see README, "Candle freshness").
 */
export function candleWindow(
  granularity: CandleGranularity,
  now: number = Date.now(),
  buckets: number = CANDLE_WINDOW_BUCKETS,
): CandleWindow {
  const g = granularity * 1000;
  const currentBucket = Math.floor(now / g) * g;
  return {
    start: new Date(currentBucket - (buckets - 1) * g).toISOString(),
    end: new Date(now).toISOString(),
  };
}

@Injectable()
export class CoinbaseService {
  private readonly logger = new Logger(CoinbaseService.name);
  readonly productId: string;
  readonly candleProductId: string;
  readonly candleGranularity: CandleGranularity;

  /**
   * The ETH-USDC price, polled every `PRICE_POLL_INTERVAL_MS` and emitted
   * when it changes. One poll is shared by every consumer (SSE clients and
   * services alike), see `sharedPollingStream`. A failed poll, or one that
   * returns another pair, is logged and skipped.
   */
  readonly ethUsdcPrice$: Observable<CoinbasePriceUpdate>;

  /**
   * The newest candle, emitted whenever any of its OHLCV values change,
   * which includes updates to the candle still being formed. Shared by every
   * consumer, see `sharedPollingStream`.
   */
  readonly ethUsdCandles$: Observable<Candle>;

  constructor(
    private readonly coinbaseSdkService: CoinbaseSdkService,
    private readonly coinbaseExchangeSdkService: CoinbaseExchangeSdkService,
    configService: ConfigService,
  ) {
    this.productId = parseProductId(
      configService.get<string>('COINBASE_PRODUCT_ID'),
    );
    this.candleProductId =
      configService.get<string>('COINBASE_CANDLE_PRODUCT_ID') ??
      DEFAULT_CANDLE_PRODUCT_ID;
    this.candleGranularity = parseGranularity(
      configService.get<string>('COINBASE_CANDLE_GRANULARITY'),
    );
    this.logger.log(`Coinbase price feed product: ${this.productId}`);
    this.logger.log(
      `Coinbase candle feed product: ${this.candleProductId} @ ${this.candleGranularity}s`,
    );
    this.ethUsdcPrice$ = sharedPollingStream(
      this._getEthUsdcPriceUpdate,
      (update) => update.price,
      PRICE_POLL_INTERVAL_MS,
      this.logger,
    );
    this.ethUsdCandles$ = sharedPollingStream(
      this._getLatestCandleJson,
      ({ start, open, high, low, close, volume }) =>
        `${start}|${open}|${high}|${low}|${close}|${volume}`,
      CANDLE_POLL_INTERVAL_MS,
      this.logger,
    );
  }

  /**
   * SDK Wrapper around `coinbaseSdkService.getPublicProduct()` to transform
   * the returned product to the `TokenPrice` DTO.
   */
  readonly _getTokenPriceJson: () => Promise<TokenPrice> =
    async (): Promise<TokenPrice> => {
      const product = await this.coinbaseSdkService.getPublicProduct(
        this.productId,
      );
      return {
        productId: product.product_id,
        baseCurrency: product.base_currency_id,
        quoteCurrency: product.quote_currency_id,
        price: product.price,
        priceChangePercent24h: product.price_percentage_change_24h,
        timestamp: new Date().toISOString(),
      };
    };

  /**
   * The current price as a `PriceUpdate`. Rejects when Coinbase reports a
   * pair other than ETH/USDC, so the stream skips that poll.
   */
  readonly _getEthUsdcPriceUpdate = async (): Promise<CoinbasePriceUpdate> => {
    const tokenPrice = await this._getTokenPriceJson();
    return toEthUsdcPriceUpdate('coinbase', tokenPrice, {
      baseToken: tokenPrice.baseCurrency,
      quoteToken: tokenPrice.quoteCurrency,
      price: tokenPrice.price,
      timestamp: tokenPrice.timestamp,
      blockNumber: null,
    });
  };

  /**
   * SDK Wrapper around `coinbaseSdkService.getPublicProductCandles()`: the
   * last `TRADE_CANDLE_WINDOW_BUCKETS` one-minute ETH-USDC candles (the
   * Advanced Trade API, so the ETH-USDC product, unlike the Exchange API
   * candle feed), oldest first. `end` is now, so each call is a new CDN
   * cache key (see README, "Candle freshness").
   */
  readonly _getEthUsdcTradeCandles = async (
    now: number = Date.now(),
  ): Promise<TradeCandle[]> => {
    const g = TRADE_CANDLE_GRANULARITY;
    const end = Math.floor(now / 1000);
    const start =
      Math.floor(end / g) * g - (TRADE_CANDLE_WINDOW_BUCKETS - 1) * g;
    const candles = await this.coinbaseSdkService.getPublicProductCandles(
      this.productId,
      start,
      end,
    );
    return candles
      .map((c) => ({
        productId: this.productId,
        granularity: g,
        start: new Date(Number(c.start) * 1000).toISOString(),
        close: c.close,
        volume: c.volume,
      }))
      .sort((a, b) => a.start.localeCompare(b.start));
  };

  /**
   * SDK Wrapper around `coinbaseExchangeSdkService.getProductCandles()` to
   * transform the newest `CandleTuple` to the `Candle` DTO.
   * Requests only the recent `candleWindow()` so the data is fresh.
   *
   * Rejects when Coinbase returns no candles, so the stream skips that poll.
   */
  readonly _getLatestCandleJson: () => Promise<Candle> =
    async (): Promise<Candle> => {
      const [latest] = await this.coinbaseExchangeSdkService.getProductCandles(
        this.candleProductId,
        this.candleGranularity,
        candleWindow(this.candleGranularity),
      );
      if (!latest) {
        throw new Error(`No candles returned for ${this.candleProductId}`);
      }
      const [time, low, high, open, close, volume] = latest;
      return {
        productId: this.candleProductId,
        granularity: this.candleGranularity,
        start: new Date(time * 1000).toISOString(),
        open,
        high,
        low,
        close,
        volume,
      };
    };
}

/**
 * The price feed's product: always `ETH-USDC`. `COINBASE_PRODUCT_ID` may be
 * left unset or set to `ETH-USDC`; any other value stops the app at startup
 * rather than streaming another pair.
 */
function parseProductId(raw: string | undefined): string {
  if (raw === undefined || raw === '' || raw === ETH_USDC_PRODUCT_ID) {
    return ETH_USDC_PRODUCT_ID;
  }
  throw new Error(
    `COINBASE_PRODUCT_ID must be ${ETH_USDC_PRODUCT_ID} (every price feed prices ETH/USDC); got "${raw}"`,
  );
}

function parseGranularity(raw: string | undefined): CandleGranularity {
  if (raw === undefined || raw === '') return DEFAULT_CANDLE_GRANULARITY;
  const value = Number(raw);
  if (!(CANDLE_GRANULARITIES as readonly number[]).includes(value)) {
    throw new Error(
      `COINBASE_CANDLE_GRANULARITY must be one of ${CANDLE_GRANULARITIES.join(', ')}; got "${raw}"`,
    );
  }
  return value as CandleGranularity;
}

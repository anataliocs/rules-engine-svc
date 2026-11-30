import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { from, Observable } from 'rxjs';
import { CoinbaseSdkService } from '../coinbasesdk/coinbase.sdk.service';
import {
  CANDLE_GRANULARITIES,
  CandleGranularity,
  CandleWindow,
  CoinbaseExchangeSdkService,
} from '../coinbaseexchangesdk/coinbase.exchange.sdk.service';
import { buildMessageEvent } from '../common/message-utils';
import { Candle } from './dto/candle';
import { TokenPrice } from './dto/token-price';

export const DEFAULT_PRODUCT_ID = 'ETH-USDC';
export const DEFAULT_CANDLE_PRODUCT_ID = 'ETH-USD';
export const DEFAULT_CANDLE_GRANULARITY: CandleGranularity = 60;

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

  constructor(
    private readonly coinbaseSdkService: CoinbaseSdkService,
    private readonly coinbaseExchangeSdkService: CoinbaseExchangeSdkService,
    configService: ConfigService,
  ) {
    this.productId =
      configService.get<string>('COINBASE_PRODUCT_ID') ?? DEFAULT_PRODUCT_ID;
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
  }

  /**
   * SDK Wrapper around `coinbaseSdkService.getPublicProduct()` to transform
   * the returned product to the `TokenPrice` DTO for use in SSE and REST.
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
   * SDK Wrapper around `coinbaseExchangeSdkService.getProductCandles()` to
   * transform the newest `CandleTuple` to the `Candle` DTO for use in SSE and REST.
   * Requests only the recent `candleWindow()` so the data is fresh.
   *
   * Rejects when Coinbase returns no candles, so the SSE stream skips that poll.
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

  /**
   * For use by SSE Controller to emit a stream of price events.
   * Convert `Promise<MessageEvent<TokenPrice>>` to `Observable<MessageEvent<TokenPrice>>`
   *
   * @returns  `Observable<MessageEvent<TokenPrice>>`
   */
  subscribeToPriceForSse(): (
    n: number,
  ) => Observable<MessageEvent<TokenPrice>> {
    return (n: number): Observable<MessageEvent<TokenPrice>> =>
      from(buildMessageEvent<TokenPrice>(n, this._getTokenPriceJson));
  }

  /**
   * For use by SSE Controller to emit a stream of candle events.
   * Convert `Promise<MessageEvent<Candle>>` to `Observable<MessageEvent<Candle>>`
   *
   * @returns  `Observable<MessageEvent<Candle>>`
   */
  subscribeToCandlesForSse(): (n: number) => Observable<MessageEvent<Candle>> {
    return (n: number): Observable<MessageEvent<Candle>> =>
      from(buildMessageEvent<Candle>(n, this._getLatestCandleJson));
  }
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

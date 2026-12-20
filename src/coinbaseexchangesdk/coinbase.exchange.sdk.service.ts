import { Inject, Injectable, Logger } from '@nestjs/common';
import { CBExchangeClient } from 'coinbase-api';

import { CONFIG_OPTIONS, SdkService, SdkServiceBase } from '../sdk/sdk.common';
import * as coinbaseExchangeSdkConfig from './coinbaseExchangeSdkConfig';

/**
 * One Exchange API candle: `[time, low, high, open, close, volume]`, where
 * `time` is the bucket start in epoch seconds. `coinbase-api` types the
 * response as `any` (and documents only 5 fields), so it is typed here.
 * @see https://docs.cdp.coinbase.com/exchange/reference/exchangerestapi_getproductcandles
 */
export type CandleTuple = [
  time: number,
  low: number,
  high: number,
  open: number,
  close: number,
  volume: number,
];

/** ISO-8601 bounds for a candles request. */
export interface CandleWindow {
  start: string;
  end: string;
}

/** Candle widths the Exchange API accepts, in seconds. */
export const CANDLE_GRANULARITIES = [60, 300, 900, 3600, 21600, 86400] as const;
export type CandleGranularity = (typeof CANDLE_GRANULARITIES)[number];

@Injectable()
export class CoinbaseExchangeSdkService
  extends SdkServiceBase<CBExchangeClient>
  implements SdkService
{
  private readonly logger: Logger = new Logger(CoinbaseExchangeSdkService.name);

  constructor(
    @Inject(CONFIG_OPTIONS)
    private options: coinbaseExchangeSdkConfig.CoinbaseExchangeSdkConfig,
  ) {
    super(`Coinbase Exchange SDK Client is not initialized.`);
    // https://github.com/tiagosiebler/coinbase-api
    this._rpcServer = new CBExchangeClient(
      options.baseUrl ? { baseUrl: options.baseUrl } : {},
    );
  }

  /**
   * Get historic rates for a product, newest candle first (no auth required).
   * Without a `window`, Coinbase returns a few hundred recent candles from a
   * CDN cache that can be up to 5 minutes old (see README, "Candle freshness").
   * @see https://docs.cdp.coinbase.com/exchange/reference/exchangerestapi_getproductcandles
   *
   * @param productId  e.g. `ETH-USD`
   * @param granularity  candle width in seconds
   * @param window  ISO-8601 `start`/`end` bounds (at most 300 candles)
   * @returns `Promise<CandleTuple[]>`
   */
  getProductCandles(
    productId: string,
    granularity: CandleGranularity,
    window?: CandleWindow,
  ): Promise<CandleTuple[]> {
    return this.rpcServer.getProductCandles({
      product_id: productId,
      granularity,
      ...window,
    }) as Promise<CandleTuple[]>;
  }

  async onModuleInit() {
    const product = (await this._rpcServer.getProduct({
      product_id: this.options.healthCheckProductId,
    })) as { id: string; status: string };
    this.connected();
    this.logger.log(
      `Coinbase Exchange SDK Client Status: ${this._rpcServerStatus} - Base URL: ${this.options.baseUrl ?? 'default'} - Product: ${product.id} (${product.status})`,
    );
  }

  onApplicationShutdown(_signal?: string) {
    this.disconnected();
    this.logger.log(`Closing Coinbase Exchange SDK Client: ${_signal}`);
  }
}

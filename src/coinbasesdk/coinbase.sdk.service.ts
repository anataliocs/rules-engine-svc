import { Inject, Injectable, Logger } from '@nestjs/common';
import { CBAdvancedTradeClient } from 'coinbase-api';

import { CONFIG_OPTIONS, SdkService, SdkServiceBase } from '../sdk/sdk.common';
import * as coinbaseSdkConfig from './coinbaseSdkConfig';

/** One candle of the public candles endpoint (not exported by `coinbase-api`). */
export type PublicProductCandle = Awaited<
  ReturnType<CBAdvancedTradeClient['getPublicProductCandles']>
>['candles'][number];

/** Response type of the public product endpoint (not exported by `coinbase-api`). */
export type PublicProduct = Awaited<
  ReturnType<CBAdvancedTradeClient['getPublicProduct']>
>;

@Injectable()
export class CoinbaseSdkService
  extends SdkServiceBase<CBAdvancedTradeClient>
  implements SdkService
{
  private readonly logger: Logger = new Logger(CoinbaseSdkService.name);

  constructor(
    @Inject(CONFIG_OPTIONS)
    private options: coinbaseSdkConfig.CoinbaseSdkConfig,
  ) {
    super(`Coinbase SDK Client is not initialized.`);
    // https://github.com/tiagosiebler/coinbase-api
    this._rpcServer = new CBAdvancedTradeClient({
      ...(options.apiKey && options.apiSecret
        ? { apiKey: options.apiKey, apiSecret: options.apiSecret }
        : {}),
      ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    });
  }

  /**
   * Get public market data for a single product (no auth required).
   * @see https://docs.cdp.coinbase.com/advanced-trade/reference/retailbrokerageapi_getpublicproduct
   *
   * @param productId  e.g. `ETH-USDC`
   * @returns `Promise<PublicProduct>`
   */
  getPublicProduct(productId: string): Promise<PublicProduct> {
    return this.rpcServer.getPublicProduct({ product_id: productId });
  }

  /**
   * Get a product's one-minute candles between `start` and `end`, newest
   * first (no auth required). `volume` is in the base currency.
   * @see https://docs.cdp.coinbase.com/advanced-trade/reference/retailbrokerageapi_getpubliccandles
   *
   * @param productId  e.g. `ETH-USDC`
   * @param start  window start, UNIX seconds
   * @param end  window end, UNIX seconds
   */
  async getPublicProductCandles(
    productId: string,
    start: number,
    end: number,
  ): Promise<PublicProductCandle[]> {
    const { candles } = await this.rpcServer.getPublicProductCandles({
      product_id: productId,
      start: String(start),
      end: String(end),
      granularity: 'ONE_MINUTE',
    });
    return candles;
  }

  async onModuleInit() {
    const { iso } = await this._rpcServer.getServerTime();
    this.connected();
    this.logger.log(
      `Coinbase SDK Client Status: ${this._rpcServerStatus} - Base URL: ${this.options.baseUrl ?? 'default'} - Server time: ${iso} - Authenticated: ${Boolean(this.options.apiKey)}`,
    );
  }

  onApplicationShutdown(_signal?: string) {
    this.disconnected();
    this.logger.log(`Closing Coinbase SDK Client: ${_signal}`);
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { from, Observable } from 'rxjs';
import { CoinbaseSdkService } from '../coinbasesdk/coinbase.sdk.service';
import { buildMessageEvent } from '../common/message-utils';
import { TokenPrice } from './dto/token-price';

export const DEFAULT_PRODUCT_ID = 'ETH-USDC';

@Injectable()
export class CoinbaseService {
  private readonly logger = new Logger(CoinbaseService.name);
  readonly productId: string;

  constructor(
    private readonly coinbaseSdkService: CoinbaseSdkService,
    configService: ConfigService,
  ) {
    this.productId =
      configService.get<string>('COINBASE_PRODUCT_ID') ?? DEFAULT_PRODUCT_ID;
    this.logger.log(`Coinbase price feed product: ${this.productId}`);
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
}

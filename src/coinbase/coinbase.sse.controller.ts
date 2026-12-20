import { Controller, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';

import { sharedSseStream } from '../common/sse-utils';
import { CoinbaseService } from './coinbase.service';
import { Candle } from './dto/candle';
import { CoinbasePriceUpdate } from './dto/token-price';

/**
 * Serves each of `CoinbaseService`'s streams as SSE. Polling, change
 * detection and sharing live in the service, so other services can consume
 * the same streams; this controller only maps them to `MessageEvent`s.
 */
@Controller('/coinbase/sse')
class CoinbaseSseController {
  private readonly ethUsdcPrice$: Observable<MessageEvent<CoinbasePriceUpdate>>;
  private readonly ethUsdCandles$: Observable<MessageEvent<Candle>>;

  constructor(private readonly coinbaseService: CoinbaseService) {
    this.ethUsdcPrice$ = sharedSseStream(this.coinbaseService.ethUsdcPrice$);
    this.ethUsdCandles$ = sharedSseStream(this.coinbaseService.ethUsdCandles$);
  }

  /** The Coinbase ETH-USDC price, as a `PriceUpdate`, when it changes. */
  @Sse('/eth-usdc-price')
  ethUsdcPrice(): Observable<MessageEvent<CoinbasePriceUpdate>> {
    return this.ethUsdcPrice$;
  }

  @Sse('/eth-usd-candles')
  ethUsdCandles(): Observable<MessageEvent<Candle>> {
    return this.ethUsdCandles$;
  }
}

export default CoinbaseSseController;

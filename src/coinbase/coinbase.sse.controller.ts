import { Controller, Logger, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';
import { sharedPollingSseStream } from '../common/sse-utils';
import { CoinbaseService } from './coinbase.service';
import { Candle } from './dto/candle';
import { TokenPrice } from './dto/token-price';

export const PRICE_POLL_INTERVAL_MS = 5000;
export const CANDLE_POLL_INTERVAL_MS = 5000;

@Controller('/coinbase/sse')
class CoinbaseSseController {
  private readonly logger = new Logger(CoinbaseSseController.name);

  /** Shared by all clients, emitted when the price changes. See `sharedPollingSseStream`. */
  private readonly ethUsdcPrice$: Observable<MessageEvent<TokenPrice>>;

  /**
   * Shared by all clients. Emits the newest candle whenever any of its OHLCV
   * values change, which includes updates to the candle still being formed.
   */
  private readonly ethUsdCandles$: Observable<MessageEvent<Candle>>;

  constructor(private readonly coinbaseService: CoinbaseService) {
    this.ethUsdcPrice$ = sharedPollingSseStream(
      this.coinbaseService.subscribeToPriceForSse(),
      (price) => price.price,
      PRICE_POLL_INTERVAL_MS,
      this.logger,
    );
    this.ethUsdCandles$ = sharedPollingSseStream(
      this.coinbaseService.subscribeToCandlesForSse(),
      ({ start, open, high, low, close, volume }) =>
        `${start}|${open}|${high}|${low}|${close}|${volume}`,
      CANDLE_POLL_INTERVAL_MS,
      this.logger,
    );
  }

  @Sse('/eth-usdc-price')
  ethUsdcPrice(): Observable<MessageEvent<TokenPrice>> {
    return this.ethUsdcPrice$;
  }

  @Sse('/eth-usd-candles')
  ethUsdCandles(): Observable<MessageEvent<Candle>> {
    return this.ethUsdCandles$;
  }
}

export default CoinbaseSseController;

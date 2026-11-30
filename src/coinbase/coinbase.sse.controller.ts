import { Controller, Logger, Sse } from '@nestjs/common';
import {
  catchError,
  distinctUntilChanged,
  EMPTY,
  mergeMap,
  Observable,
  shareReplay,
  timer,
} from 'rxjs';
import { CoinbaseService } from './coinbase.service';
import { TokenPrice } from './dto/token-price';

export const PRICE_POLL_INTERVAL_MS = 5000;

@Controller('/coinbase/sse')
class CoinbaseSseController {
  private readonly logger = new Logger(CoinbaseSseController.name);

  /**
   * One Coinbase poll shared by every connected client, built once.
   * - `timer(0, interval)`: poll immediately, then every interval; ticks are
   *   0, 1, 2… and become the SSE event `id`s.
   * - `catchError` per poll: a failed request is logged and skipped so a
   *   transient API error does not terminate the stream.
   * - `distinctUntilChanged`: only emit when the price changes (bounded
   *   memory, unlike `distinct`).
   * - `shareReplay({ bufferSize: 1, refCount: true })`: clients share one
   *   poll, a client joining mid-stream gets the latest price immediately,
   *   and polling stops once the last client disconnects.
   */
  private readonly ethUsdcPrice$: Observable<MessageEvent<TokenPrice>>;

  constructor(private readonly coinbaseService: CoinbaseService) {
    const fetchPrice = this.coinbaseService.subscribeToPriceForSse();
    this.ethUsdcPrice$ = timer(0, PRICE_POLL_INTERVAL_MS).pipe(
      mergeMap((n) =>
        fetchPrice(n).pipe(
          catchError((err: Error) => {
            this.logger.warn(`Price poll ${n} failed: ${err.message}`);
            return EMPTY;
          }),
        ),
      ),
      distinctUntilChanged((prev, curr) => prev.data.price === curr.data.price),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
  }

  @Sse('/eth-usdc-price')
  ethUsdcPrice(): Observable<MessageEvent<TokenPrice>> {
    return this.ethUsdcPrice$;
  }
}

export default CoinbaseSseController;

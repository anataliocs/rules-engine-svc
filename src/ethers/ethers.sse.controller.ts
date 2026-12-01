import { Controller, Logger, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';
import { sharedEventSseStream } from '../common/sse-utils';
import { EthersService } from './ethers.service';
import { SpotPriceWithQuotes } from './dto/execution-quote';

/** First resubscribe delay after the stream fails. It doubles per failed attempt. */
export const SPOT_PRICE_RETRY_BASE_MS = 1000;
/** Upper bound for the resubscribe delay. */
export const SPOT_PRICE_RETRY_MAX_MS = 30_000;

@Controller('/ethers/sse')
class EthersSseController {
  private readonly logger = new Logger(EthersSseController.name);

  /**
   * Shared by all clients. Pushed from the pair's on-chain `Sync` events and
   * emitted when the reserves change. Keyed on both reserves, not just the
   * price: added or removed liquidity leaves the mid price alone but changes
   * every execution quote. See `sharedEventSseStream`.
   */
  private readonly ethUsdcPrice$: Observable<MessageEvent<SpotPriceWithQuotes>>;

  constructor(private readonly ethersService: EthersService) {
    this.ethUsdcPrice$ = sharedEventSseStream(
      this.ethersService.subscribeToSpotPriceForSse(),
      (spot) => `${spot.reserve0}/${spot.reserve1}`,
      SPOT_PRICE_RETRY_BASE_MS,
      SPOT_PRICE_RETRY_MAX_MS,
      this.logger,
    );
  }

  @Sse('/eth-usdc-price')
  ethUsdcPrice(): Observable<MessageEvent<SpotPriceWithQuotes>> {
    return this.ethUsdcPrice$;
  }
}

export default EthersSseController;

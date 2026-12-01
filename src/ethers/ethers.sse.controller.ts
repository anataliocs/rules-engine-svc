import { Controller, Logger, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';
import { sharedEventSseStream } from '../common/sse-utils';
import { EthersService } from './ethers.service';
import { SpotPrice } from './dto/spot-price';

/** First resubscribe delay after the stream fails. It doubles per failed attempt. */
export const SPOT_PRICE_RETRY_BASE_MS = 1000;
/** Upper bound for the resubscribe delay. */
export const SPOT_PRICE_RETRY_MAX_MS = 30_000;

@Controller('/ethers/sse')
class EthersSseController {
  private readonly logger = new Logger(EthersSseController.name);

  /**
   * Shared by all clients. Pushed from the pair's on-chain `Sync` events and
   * emitted when the price changes. See `sharedEventSseStream`.
   */
  private readonly ethUsdcPrice$: Observable<MessageEvent<SpotPrice>>;

  constructor(private readonly ethersService: EthersService) {
    this.ethUsdcPrice$ = sharedEventSseStream(
      this.ethersService.subscribeToSpotPriceForSse(),
      (spot) => spot.price,
      SPOT_PRICE_RETRY_BASE_MS,
      SPOT_PRICE_RETRY_MAX_MS,
      this.logger,
    );
  }

  @Sse('/eth-usdc-price')
  ethUsdcPrice(): Observable<MessageEvent<SpotPrice>> {
    return this.ethUsdcPrice$;
  }
}

export default EthersSseController;

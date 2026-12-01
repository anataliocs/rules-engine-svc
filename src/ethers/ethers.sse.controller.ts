import { Controller, Logger, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';
import { sharedEventSseStream } from '../common/sse-utils';
import { EthersService } from './ethers.service';
import { SpotPriceWithQuotes } from './dto/execution-quote';
import { V3SpotPriceWithQuotes } from './dto/v3-spot-price';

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

  /**
   * Shared by all clients. Pushed from the V3 pool's on-chain `Swap` events
   * (and `Mint`/`Burn`, which re-read `slot0`). Emitted when the price, the
   * in-range liquidity or the liquidity range changes: any of them moves the
   * quotes. See `sharedEventSseStream`.
   */
  private readonly ethUsdcV3Price$: Observable<
    MessageEvent<V3SpotPriceWithQuotes>
  >;

  constructor(private readonly ethersService: EthersService) {
    this.ethUsdcPrice$ = sharedEventSseStream(
      this.ethersService.subscribeToSpotPriceForSse(),
      (spot) => `${spot.reserve0}/${spot.reserve1}`,
      SPOT_PRICE_RETRY_BASE_MS,
      SPOT_PRICE_RETRY_MAX_MS,
      this.logger,
    );
    this.ethUsdcV3Price$ = sharedEventSseStream(
      this.ethersService.subscribeToV3PriceForSse(),
      (v3) =>
        [
          v3.sqrtPriceX96,
          v3.liquidity,
          v3.liquidityRange?.tickLower,
          v3.liquidityRange?.tickUpper,
        ].join('/'),
      SPOT_PRICE_RETRY_BASE_MS,
      SPOT_PRICE_RETRY_MAX_MS,
      this.logger,
    );
  }

  @Sse('/eth-usdc-price')
  ethUsdcPrice(): Observable<MessageEvent<SpotPriceWithQuotes>> {
    return this.ethUsdcPrice$;
  }

  @Sse('/uniswap-v3/eth-usdc-price')
  ethUsdcV3Price(): Observable<MessageEvent<V3SpotPriceWithQuotes>> {
    return this.ethUsdcV3Price$;
  }
}

export default EthersSseController;

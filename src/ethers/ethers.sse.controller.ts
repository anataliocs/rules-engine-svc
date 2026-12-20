import { Controller, Sse } from '@nestjs/common';
import { Observable } from 'rxjs';

import { sharedSseStream } from '../common/sse-utils';
import {
  UniswapV2PriceUpdate,
  UniswapV3PriceUpdate,
  UniswapV4PriceUpdate,
} from './dto/price-updates';
import { EthersService } from './ethers.service';

/**
 * Serves each of `EthersService`'s price streams as SSE, one source per
 * endpoint. Subscriptions, retries, change detection and sharing live in the
 * service, so other services can consume the same streams; this controller
 * only maps them to `MessageEvent`s.
 */
@Controller('/ethers/sse')
class EthersSseController {
  private readonly ethUsdcPrice$: Observable<
    MessageEvent<UniswapV2PriceUpdate>
  >;
  private readonly ethUsdcV3Price$: Observable<
    MessageEvent<UniswapV3PriceUpdate>
  >;
  private readonly ethUsdcV4Price$: Observable<
    MessageEvent<UniswapV4PriceUpdate>
  >;

  constructor(private readonly ethersService: EthersService) {
    this.ethUsdcPrice$ = sharedSseStream(this.ethersService.ethUsdcV2Price$);
    this.ethUsdcV3Price$ = sharedSseStream(this.ethersService.ethUsdcV3Price$);
    this.ethUsdcV4Price$ = sharedSseStream(this.ethersService.ethUsdcV4Price$);
  }

  /** The Uniswap V2 price, as a `PriceUpdate`, when the reserves change. */
  @Sse('/eth-usdc-price')
  ethUsdcPrice(): Observable<MessageEvent<UniswapV2PriceUpdate>> {
    return this.ethUsdcPrice$;
  }

  /** The Uniswap V3 price, as a `PriceUpdate`, when the pool state changes. */
  @Sse('/uniswap-v3/eth-usdc-price')
  ethUsdcV3Price(): Observable<MessageEvent<UniswapV3PriceUpdate>> {
    return this.ethUsdcV3Price$;
  }

  /** The Uniswap V4 price, as a `PriceUpdate`, when the pool state or fees change. */
  @Sse('/uniswap-v4/eth-usdc-price')
  ethUsdcV4Price(): Observable<MessageEvent<UniswapV4PriceUpdate>> {
    return this.ethUsdcV4Price$;
  }
}

export default EthersSseController;

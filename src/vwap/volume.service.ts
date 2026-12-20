import { Injectable, Logger } from '@nestjs/common';
import {
  catchError,
  defer,
  EMPTY,
  exhaustMap,
  from,
  map,
  mergeMap,
  Observable,
  share,
  timer,
} from 'rxjs';

import { CoinbaseService } from '../coinbase/coinbase.service';
import { ETH_USDC_PAIR, PriceSource } from '../common/dto/price-update';
import { assertEthUsdc } from '../common/price-utils';
import { sharedLiveStream } from '../common/stream-utils';
import {
  EthersService,
  PairSpec,
  PoolEvent,
  SPOT_PRICE_RETRY_BASE_MS,
  SPOT_PRICE_RETRY_MAX_MS,
} from '../ethers/ethers.service';
import { PoolLog } from '../etherssdk/ethers.sdk.service';
import { VolumeEvent, VolumeTick } from './dto/volume-tick';
import {
  CandleVolume,
  CandleVolumeTracker,
  RawVolume,
  sidesOf,
  swapVolume,
  v2SwapVolume,
  volumeFields,
} from './volume-math';

/** How often Coinbase's ETH-USDC candles are polled for volume. */
export const VOLUME_POLL_INTERVAL_MS = 5000;

const NO_VOLUME: RawVolume = { base: 0n, quote: 0n };

/**
 * Real-time ETH/USDC trade volume per price source, as `VolumeTick`s: the
 * weights for a volume-weighted average price (see `vwap()`).
 *
 * - Coinbase: the growth of the one-minute ETH-USDC candles' volume between
 *   polls (Advanced Trade API), priced at the candle's close.
 * - Uniswap V2: each pair `Swap`'s USDC and WETH in + out; `Mint`/`Burn`
 *   are ticks with volume 0.
 * - Uniswap V3/V4: each `Swap`'s absolute USDC and ETH deltas; `Mint`/`Burn`
 *   (V3) and `ModifyLiquidity`/`ProtocolFeeUpdated` (V4) are ticks with
 *   volume 0.
 *
 * Each stream is shared by its consumers and starts when the first one
 * subscribes: volume is counted from then on, never replayed. After a
 * disconnect the on-chain streams resubscribe with backoff; swaps mined in
 * between are not counted.
 */
@Injectable()
export class VolumeService {
  private readonly logger = new Logger(VolumeService.name);

  readonly coinbaseVolume$: Observable<VolumeTick>;
  readonly uniswapV2Volume$: Observable<VolumeTick>;
  readonly uniswapV3Volume$: Observable<VolumeTick>;
  readonly uniswapV4Volume$: Observable<VolumeTick>;

  constructor(
    private readonly coinbaseService: CoinbaseService,
    private readonly ethersService: EthersService,
  ) {
    const { pair, v4Pair } = ethersService;
    this.coinbaseVolume$ = this.coinbaseVolume();
    this.uniswapV2Volume$ = this.onChainVolume(
      'uniswap-v2',
      pair,
      ethersService.v2PoolEvents(),
      (swap) => v2SwapVolume(swap, pair),
    );
    this.uniswapV3Volume$ = this.onChainVolume(
      'uniswap-v3',
      pair,
      ethersService.v3PoolEvents(),
      ({ amount0, amount1 }) => swapVolume(amount0, amount1, pair),
    );
    this.uniswapV4Volume$ = this.onChainVolume(
      'uniswap-v4',
      v4Pair,
      ethersService.v4PoolEvents(),
      ({ amount0, amount1 }) => swapVolume(amount0, amount1, v4Pair),
    );
  }

  /** The volume stream of `source`. */
  volume$(source: PriceSource): Observable<VolumeTick> {
    switch (source) {
      case 'coinbase':
        return this.coinbaseVolume$;
      case 'uniswap-v2':
        return this.uniswapV2Volume$;
      case 'uniswap-v3':
        return this.uniswapV3Volume$;
      case 'uniswap-v4':
        return this.uniswapV4Volume$;
    }
  }

  /**
   * Polls the ETH-USDC candles every `VOLUME_POLL_INTERVAL_MS`, one request
   * at a time (a tick that finds one in flight is skipped), and emits a tick
   * per candle whose volume grew. A failed poll is logged and skipped. Each
   * subscription starts its own baseline (see `CandleVolumeTracker`).
   */
  private coinbaseVolume(): Observable<VolumeTick> {
    return defer(() => {
      const tracker = new CandleVolumeTracker();
      return timer(0, VOLUME_POLL_INTERVAL_MS).pipe(
        exhaustMap((n) =>
          defer(() => this.coinbaseService._getEthUsdcTradeCandles()).pipe(
            catchError((err: Error) => {
              this.logger.warn(`Volume poll ${n} failed: ${err.message}`);
              return EMPTY;
            }),
          ),
        ),
        mergeMap((candles) => from(tracker.update(candles))),
        map((traded) => this.candleTick(traded)),
      );
    }).pipe(share());
  }

  private candleTick({ candle, close, ...volume }: CandleVolume): VolumeTick {
    return {
      source: 'coinbase',
      pair: ETH_USDC_PAIR,
      event: 'Candle',
      ...volumeFields(volume, close),
      estimated: true,
      blockNumber: null,
      transactionHash: null,
      logIndex: null,
      candleStart: candle.start,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * A tick per pool event: a `Swap`'s volume from `volumeOf`, any other
   * event volume 0. Checks once that `spec` prices ETH/USDC.
   */
  private onChainVolume<
    Swap,
    NonSwap extends Exclude<VolumeEvent, 'Swap' | 'Candle'>,
  >(
    source: PriceSource,
    spec: PairSpec,
    events: Observable<PoolEvent<Swap, NonSwap>>,
    volumeOf: (swap: Swap) => RawVolume,
  ): Observable<VolumeTick> {
    const { base, quote } = sidesOf(spec);
    assertEthUsdc(source, base, quote);
    return sharedLiveStream(
      events.pipe(
        map((e) =>
          this.poolTick(
            source,
            e.event,
            'swap' in e ? volumeOf(e.swap) : NO_VOLUME,
            e.log,
          ),
        ),
      ),
      SPOT_PRICE_RETRY_BASE_MS,
      SPOT_PRICE_RETRY_MAX_MS,
      this.logger,
    );
  }

  private poolTick(
    source: PriceSource,
    event: VolumeEvent,
    volume: RawVolume,
    log: PoolLog,
  ): VolumeTick {
    return {
      source,
      pair: ETH_USDC_PAIR,
      event,
      ...volumeFields(volume),
      estimated: false,
      blockNumber: log.blockNumber,
      transactionHash: log.transactionHash,
      logIndex: log.logIndex,
      candleStart: null,
      timestamp: new Date().toISOString(),
    };
  }
}

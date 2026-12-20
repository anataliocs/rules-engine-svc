import { Controller, NotFoundException, Param, Sse } from '@nestjs/common';
import { map, Observable } from 'rxjs';

import { PRICE_SOURCES, PriceSource } from '../common/dto/price-update';
import { sharedSseStream } from '../common/sse-utils';
import { RollingVwapDto } from './dto/rolling-vwap';
import { VolumeTick } from './dto/volume-tick';
import { toRollingVwapDto } from './rolling-vwap';
import { VolumeService } from './volume.service';
import { VwapService } from './vwap.service';

const isPriceSource = (source: string): source is PriceSource =>
  (PRICE_SOURCES as readonly string[]).includes(source);

/**
 * Serves each source's ETH/USDC volume stream, and the rolling composite
 * VWAP, as SSE. Volume is an increment, so it is not replayed: a client gets
 * the volume traded after it connects. The VWAP is a state: a client that
 * connects mid-stream gets the latest one at once.
 */
@Controller('/vwap/sse')
class VwapSseController {
  private readonly volume$: Record<
    PriceSource,
    Observable<MessageEvent<VolumeTick>>
  >;

  private readonly vwap$: Observable<MessageEvent<RollingVwapDto>>;

  constructor(
    private readonly volumeService: VolumeService,
    vwapService: VwapService,
  ) {
    this.vwap$ = sharedSseStream(
      vwapService.ethUsdcVwap$.pipe(map(toRollingVwapDto)),
    );
    this.volume$ = Object.fromEntries(
      PRICE_SOURCES.map((source) => [
        source,
        sharedSseStream(this.volumeService.volume$(source), {
          replayLatest: false,
        }),
      ]),
    ) as Record<PriceSource, Observable<MessageEvent<VolumeTick>>>;
  }

  /** The rolling ETH/USDC VWAP across every source. */
  @Sse('/eth-usdc-vwap')
  vwap(): Observable<MessageEvent<RollingVwapDto>> {
    return this.vwap$;
  }

  /** `source`: `coinbase`, `uniswap-v2`, `uniswap-v3` or `uniswap-v4`. */
  @Sse('/:source/eth-usdc-volume')
  volume(
    @Param('source') source: string,
  ): Observable<MessageEvent<VolumeTick>> {
    if (!isPriceSource(source)) {
      throw new NotFoundException(
        `Unknown source "${source}"; expected one of ${PRICE_SOURCES.join(', ')}`,
      );
    }
    return this.volume$[source];
  }
}

export default VwapSseController;

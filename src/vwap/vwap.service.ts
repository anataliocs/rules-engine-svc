import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { merge, Observable, shareReplay } from 'rxjs';

import { PRICE_SOURCES } from '../common/dto/price-update';
import { RollingVwap, rollingVwap } from './rolling-vwap';
import { VolumeService } from './volume.service';

/** Default length of the rolling VWAP window. */
export const DEFAULT_VWAP_WINDOW_SECONDS = 300;
/** Longest window accepted: one day. */
export const MAX_VWAP_WINDOW_SECONDS = 86_400;

/**
 * The composite ETH/USDC price: a rolling volume-weighted average across
 * every source (Coinbase and Uniswap V2, V3, V4), over the last
 * `VWAP_WINDOW_SECONDS`.
 */
@Injectable()
export class VwapService {
  private readonly logger = new Logger(VwapService.name);
  readonly windowMs: number;

  /**
   * The rolling VWAP (see `rollingVwap`), emitted on subscribe, on every
   * volume tick from any source (appended to it), and as trades expire.
   * Shared by every consumer: one window and one subscription to each
   * source's volume. A consumer that subscribes mid-stream gets the latest
   * value at once. The window starts empty when the first consumer
   * subscribes and is dropped when the last one leaves.
   */
  readonly ethUsdcVwap$: Observable<RollingVwap>;

  constructor(volumeService: VolumeService, configService: ConfigService) {
    this.windowMs =
      parseWindowSeconds(configService.get<string>('VWAP_WINDOW_SECONDS')) *
      1000;
    this.logger.log(
      `Rolling VWAP over ${this.windowMs / 1000}s of ${PRICE_SOURCES.join(', ')} volume`,
    );
    this.ethUsdcVwap$ = merge(
      ...PRICE_SOURCES.map((source) => volumeService.volume$(source)),
    ).pipe(
      rollingVwap(this.windowMs),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
  }
}

function parseWindowSeconds(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_VWAP_WINDOW_SECONDS;
  const seconds = Number(raw);
  if (
    !Number.isInteger(seconds) ||
    seconds < 1 ||
    seconds > MAX_VWAP_WINDOW_SECONDS
  ) {
    throw new Error(
      `VWAP_WINDOW_SECONDS must be a whole number of seconds from 1 to ${MAX_VWAP_WINDOW_SECONDS}; got "${raw}"`,
    );
  }
  return seconds;
}

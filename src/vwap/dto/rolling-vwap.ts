import { ETH_USDC_PAIR, PriceSource } from '../../common/dto/price-update';
import { VolumeTick } from './volume-tick';

/**
 * Volume and VWAP of a window, as JSON: the bigints of `WindowVolume` as
 * decimal strings with every digit of the token, so they convert back
 * exactly (`price`: 6 digits, USDC per ETH).
 */
export class SourceVwapDto {
  /** `quoteVolume / baseVolume`, rounded down. `null` when nothing traded */
  price: string | null;
  /** ETH traded in the window */
  baseVolume: string;
  /** USDC traded in the window */
  quoteVolume: string;
  /** Ticks with volume in the window */
  trades: number;
}

/** The rolling VWAP as served over SSE (see `RollingVwap`). */
export class RollingVwapDto extends SourceVwapDto {
  pair: typeof ETH_USDC_PAIR;
  /** Each source's part of the window, and its own VWAP */
  sources: Record<PriceSource, SourceVwapDto>;
  windowSeconds: number;
  /** ISO-8601: trades seen after `windowStart` and up to `windowEnd` are in */
  windowStart: string;
  windowEnd: string;
  /** `false` until the stream has run for a whole window */
  windowComplete: boolean;
  /** `start`, `tick` (a volume tick arrived) or `expiry` (trades left the window) */
  trigger: 'start' | 'tick' | 'expiry';
  /** The volume tick this VWAP is appended to; `null` for `start` and `expiry` */
  tick: VolumeTick | null;
}

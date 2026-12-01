import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { getAddress } from 'ethers';
import { catchError, concatMap, defer, EMPTY, from, Observable } from 'rxjs';
import {
  EthersSdkService,
  LiquidityChangeListener,
  PoolLog,
  SwapListener,
  SyncListener,
  V3PoolConfig,
  V3PriceState,
  V4PoolChangeListener,
  V4PriceState,
  V4SwapListener,
} from '../etherssdk/ethers.sdk.service';
import { SpotPriceWithQuotes } from './dto/execution-quote';
import { SpotPrice } from './dto/spot-price';
import { TickRange, V3SpotPriceWithQuotes } from './dto/v3-spot-price';
import { V4SpotPriceWithQuotes } from './dto/v4-spot-price';
import {
  buildExecutionQuotes,
  executionQuotes,
  formatPrice,
  Mid,
  Side,
} from './execution-quotes';
import {
  activeTickRange,
  bitmapPosition,
  compress,
  getSqrtRatioAtTick,
  MissingTickData,
  Q192,
  swapExactInput,
  TickData,
} from './uniswap-v3-math';
import {
  NATIVE_CURRENCY,
  NO_HOOKS,
  PoolKey,
  poolIdOf,
  protocolFeeFor,
  swapExactInputV4,
  swapFeeOf,
  unquotableReason,
} from './uniswap-v4-math';

export interface PairToken {
  symbol: string;
  address: string;
  decimals: number;
}

export interface PairSpec {
  token0: PairToken;
  token1: PairToken;
  /** Which token is priced: the other one is the quote. */
  base: 'token0' | 'token1';
}

/** Uniswap V2 USDC/WETH pair on Ethereum mainnet. */
export const UNISWAP_V2_USDC_WETH_PAIR =
  '0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc';

/** token0 is USDC and token1 is WETH (sorted by address), so ETH is priced in USDC. */
export const USDC_WETH: PairSpec = {
  token0: {
    symbol: 'USDC',
    address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    decimals: 6,
  },
  token1: {
    symbol: 'WETH',
    address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    decimals: 18,
  },
  base: 'token1',
};

/** Fractional digits of `SpotPrice.price`: USDC's precision. */
export const SPOT_PRICE_DECIMALS = 6;

/**
 * Spot (mid-market) price of 1 base token in the quote token, from raw
 * reserves: `(quoteReserve / 10^quoteDecimals) / (baseReserve / 10^baseDecimals)`.
 * Uses bigint math, so no precision is lost before rounding down to `decimals`
 * fractional digits. Throws when the base reserve is 0 (no liquidity).
 */
export function spotPrice(
  reserve0: bigint,
  reserve1: bigint,
  spec: PairSpec,
  decimals: number = SPOT_PRICE_DECIMALS,
): string {
  const { base, quote } = orient(reserve0, reserve1, spec);
  if (base.reserve === 0n) {
    throw new Error(`Pair has no ${base.symbol} liquidity`);
  }
  return formatPrice(quote.reserve, quote, base.reserve, base, decimals);
}

/** The pair's reserves as the priced (base) side and the quote side. */
export function orient(
  reserve0: bigint,
  reserve1: bigint,
  spec: PairSpec,
): { base: Side; quote: Side } {
  const side0 = { reserve: reserve0, ...spec.token0 };
  const side1 = { reserve: reserve1, ...spec.token1 };
  return spec.base === 'token0'
    ? { base: side0, quote: side1 }
    : { base: side1, quote: side0 };
}

/** Uniswap V3 USDC/WETH 0.05% pool on Ethereum mainnet: the deepest ETH/USDC pool. */
export const UNISWAP_V3_USDC_WETH_POOL =
  '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640';

/** Most tick reads (`tickBitmap` words, `ticks`) one V3 update may make. */
export const MAX_TICK_LOADS = 32;

/**
 * The V3 mid price as an exact fraction of raw units. `sqrtPriceX96² / 2^192`
 * is raw token1 per raw token0; pricing token1 inverts it.
 */
export function v3Mid(sqrtPriceX96: bigint, spec: PairSpec): Mid {
  const squared = sqrtPriceX96 * sqrtPriceX96;
  return spec.base === 'token1'
    ? { quote: Q192, base: squared }
    : { quote: squared, base: Q192 };
}

/** The base token's price in the quote token at `sqrtPriceX96`, rounded down. */
export function v3Price(
  sqrtPriceX96: bigint,
  spec: PairSpec,
  decimals: number = SPOT_PRICE_DECIMALS,
): string {
  const { base, quote } = orient(0n, 0n, spec);
  const mid = v3Mid(sqrtPriceX96, spec);
  return formatPrice(mid.quote, quote, mid.base, base, decimals);
}

/** A tick range with the prices at its ends, low to high. */
export function tickRangeOf(
  tickLower: number,
  tickUpper: number,
  spec: PairSpec,
): TickRange {
  const atLower = v3Price(getSqrtRatioAtTick(tickLower), spec);
  const atUpper = v3Price(getSqrtRatioAtTick(tickUpper), spec);
  // A higher tick is a higher token1/token0 price: lower when pricing token1.
  const [priceLow, priceHigh] =
    spec.base === 'token1' ? [atUpper, atLower] : [atLower, atUpper];
  return { tickLower, tickUpper, priceLow, priceHigh };
}

/** Uniswap V4 singleton `PoolManager` on Ethereum mainnet. */
export const UNISWAP_V4_POOL_MANAGER =
  '0x000000000004444c5dc75cB358380D2e3dE08A90';

/** Uniswap V4 `StateView` lens on Ethereum mainnet (reads `PoolManager` state by `PoolId`). */
export const UNISWAP_V4_STATE_VIEW =
  '0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227';

/**
 * V4 pools hold native ETH, not WETH. The zero address sorts first, so ETH
 * is currency0 and USDC currency1: unlike V2/V3, the priced token is token0.
 */
export const ETH_USDC: PairSpec = {
  token0: { symbol: 'ETH', address: NATIVE_CURRENCY, decimals: 18 },
  token1: USDC_WETH.token0,
  base: 'token0',
};

/**
 * The mainnet ETH/USDC 0.05% V4 pool without hooks
 * (`PoolId` 0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27).
 */
export const UNISWAP_V4_ETH_USDC_POOL_KEY: PoolKey = {
  currency0: ETH_USDC.token0.address,
  currency1: ETH_USDC.token1.address,
  fee: 500,
  tickSpacing: 10,
  hooks: NO_HOOKS,
};

/** A position on chain: a snapshot (no log index) is the end of its block. */
type ChainPosition = { blockNumber: number; logIndex: number | null };

/** True when `a` is a later point on chain than `b`. */
function isAfter(a: ChainPosition, b: ChainPosition): boolean {
  if (a.blockNumber !== b.blockNumber) return a.blockNumber > b.blockNumber;
  return (a.logIndex ?? Infinity) > (b.logIndex ?? Infinity);
}

/** A V3 pool state at an on-chain position, before it is mapped to the DTO. */
export interface V3Update extends ChainPosition {
  state: V3PriceState;
  source: V3SpotPriceWithQuotes['source'];
  transactionHash: string | null;
}

/** A V4 pool state at an on-chain position, before it is mapped to the DTO. */
export interface V4Update extends ChainPosition {
  state: V4PriceState;
  source: V4SpotPriceWithQuotes['source'];
  transactionHash: string | null;
}

/**
 * Tick state loaded for one V3 or V4 subscription. A liquidity change marks
 * it stale: it is cleared before the next update is mapped.
 */
interface TickCache {
  data: TickData;
  stale: boolean;
}

const emptyTickCache = (): TickCache => ({
  data: { words: new Map(), liquidityNet: new Map() },
  stale: false,
});

/** Where a pool's tick state is read from, pinned to a block. */
interface TickSource {
  tickSpacing: number;
  word(wordPos: number, blockNumber: number): Promise<bigint>;
  liquidityNet(tick: number, blockNumber: number): Promise<bigint>;
}

/**
 * The price fields shared by the V3 and V4 DTOs: the exact mid from
 * `sqrtPriceX96`, its tick-spacing bucket, and the liquidity range around it.
 */
function priceView(
  spec: PairSpec,
  state: V3PriceState,
  tickSpacing: number,
  ticks: TickData,
) {
  const active = activeTickRange(ticks, state.tick, tickSpacing, 1);
  const bucketLower = compress(state.tick, tickSpacing) * tickSpacing;
  return {
    price: v3Price(state.sqrtPriceX96, spec),
    sqrtPriceX96: state.sqrtPriceX96.toString(),
    tick: state.tick,
    liquidity: state.liquidity.toString(),
    tickRange: tickRangeOf(bucketLower, bucketLower + tickSpacing, spec),
    liquidityRange:
      active.tickLower === null || active.tickUpper === null
        ? null
        : tickRangeOf(active.tickLower, active.tickUpper, spec),
  };
}

@Injectable()
export class EthersService implements OnModuleInit {
  private readonly logger = new Logger(EthersService.name);
  readonly pair: PairSpec = USDC_WETH;

  /** Last gas price read, and the block of the update it was read for. */
  private gas?: { blockNumber: number; gasPriceWei: bigint };

  /** The V3 pool's fee tier and tick spacing, read at startup. */
  private v3Pool: V3PoolConfig;
  private v3Ticks: TickSource;

  /** The V4 pool (ETH is currency0, so it is priced as token0). */
  readonly v4Pair: PairSpec = ETH_USDC;
  private v4Ticks: TickSource;
  /**
   * The V4 pool's fees from the latest `StateView` read or
   * `ProtocolFeeUpdated`, applied to `Swap` logs (which don't carry them).
   */
  private v4Fees: { lpFee: number; protocolFee: number };

  constructor(private readonly ethersSdkService: EthersSdkService) {}

  /**
   * Refuse to start against a V2 pair or V3 pool whose tokens are not
   * `this.pair`'s: the price would be wrong, inverted or mis-scaled.
   */
  async onModuleInit() {
    const sdk = this.ethersSdkService;
    const [v2Tokens, v3Pool, v4Manager, v4Slot0] = await Promise.all([
      sdk.getTokens(),
      sdk.getV3PoolConfig(),
      sdk.getV4StateViewPoolManager(),
      sdk.getV4Slot0(),
    ]);
    this.checkTokens('Pair', sdk.pairAddress, v2Tokens);
    this.checkTokens('V3 pool', sdk.v3PoolAddress, v3Pool);
    this.checkV4Pool(v4Manager, v4Slot0);
    this.v3Pool = v3Pool;
    this.v3Ticks = {
      tickSpacing: v3Pool.tickSpacing,
      word: (w, block) => sdk.getTickBitmap(w, block),
      liquidityNet: (t, block) => sdk.getTickLiquidityNet(t, block),
    };
    this.v4Ticks = {
      tickSpacing: sdk.v4Pool.key.tickSpacing,
      word: (w, block) => sdk.getV4TickBitmap(w, block),
      liquidityNet: (t, block) => sdk.getV4TickLiquidityNet(t, block),
    };
    this.v4Fees = { lpFee: v4Slot0.lpFee, protocolFee: v4Slot0.protocolFee };
    const { key, id } = sdk.v4Pool;
    this.logger.log(
      `Ethers spot price feeds: ${this.baseToken()}-${this.quoteToken()} from V2 pair ${sdk.pairAddress} and V3 pool ${sdk.v3PoolAddress} (fee ${v3Pool.fee / 10_000}%, tick spacing ${v3Pool.tickSpacing}); ETH-USDC from V4 pool ${id} (fee ${key.fee / 10_000}%, protocol fee ${protocolFeeFor(v4Slot0.protocolFee, true)}/${protocolFeeFor(v4Slot0.protocolFee, false)} pips, tick spacing ${key.tickSpacing}, hooks ${key.hooks})`,
    );
  }

  /**
   * Refuse to start on a V4 pool that is not the ETH/USDC pool asked for,
   * that doesn't exist, that is read through a `StateView` of another
   * `PoolManager`, or whose swaps a hook or dynamic fee can change (the
   * quotes would be silently wrong).
   */
  private checkV4Pool(stateViewManager: string, slot0: V4PriceState) {
    const sdk = this.ethersSdkService;
    const { key, id } = sdk.v4Pool;
    const label = `V4 pool ${id}`;
    if (poolIdOf(key) !== id) {
      throw new Error(`${label} is not the PoolId of its key`);
    }
    if (
      getAddress(key.currency0) !== this.v4Pair.token0.address ||
      getAddress(key.currency1) !== this.v4Pair.token1.address
    ) {
      throw new Error(
        `${label} holds ${key.currency0}/${key.currency1}, expected ${this.v4Pair.token0.symbol}/${this.v4Pair.token1.symbol}`,
      );
    }
    const reason = unquotableReason(key);
    if (reason) throw new Error(`${label} can't be quoted: ${reason}`);
    if (getAddress(stateViewManager) !== getAddress(sdk.v4PoolManagerAddress)) {
      throw new Error(
        `StateView ${sdk.v4StateViewAddress} reads PoolManager ${stateViewManager}, not ${sdk.v4PoolManagerAddress}`,
      );
    }
    if (slot0.sqrtPriceX96 === 0n) {
      throw new Error(
        `${label} is not initialized on PoolManager ${sdk.v4PoolManagerAddress} (check fee, tick spacing and hooks)`,
      );
    }
  }

  private checkTokens(
    kind: string,
    address: string,
    { token0, token1 }: { token0: string; token1: string },
  ) {
    const expected = [this.pair.token0.address, this.pair.token1.address];
    if (
      getAddress(token0) !== expected[0] ||
      getAddress(token1) !== expected[1]
    ) {
      throw new Error(
        `${kind} ${address} holds ${token0}/${token1}, expected ${this.pair.token0.symbol}/${this.pair.token1.symbol} (${expected.join('/')})`,
      );
    }
  }

  /** Maps raw reserves at an on-chain position to the `SpotPrice` DTO. */
  readonly _toSpotPrice = (
    reserve0: bigint,
    reserve1: bigint,
    at: Pick<
      SpotPrice,
      'source' | 'blockNumber' | 'transactionHash' | 'logIndex'
    >,
  ): SpotPrice => ({
    pair: this.ethersSdkService.pairAddress,
    baseToken: this.baseToken(),
    quoteToken: this.quoteToken(),
    price: spotPrice(reserve0, reserve1, this.pair),
    reserve0: reserve0.toString(),
    reserve1: reserve1.toString(),
    ...at,
    timestamp: new Date().toISOString(),
  });

  /**
   * SDK Wrapper around `ethersSdkService.getReserves()` to read the current
   * reserves, pinned to one block, as the `SpotPrice` DTO.
   */
  readonly _getSpotPriceJson: () => Promise<SpotPrice> =
    async (): Promise<SpotPrice> => {
      const blockNumber = await this.ethersSdkService.getBlockNumber();
      const { reserve0, reserve1 } =
        await this.ethersSdkService.getReserves(blockNumber);
      return this._toSpotPrice(reserve0, reserve1, {
        source: 'getReserves',
        blockNumber,
        transactionHash: null,
        logIndex: null,
      });
    };

  /**
   * The current gas price, read at most once per block: several `Sync` logs
   * in one block share one `eth_gasPrice`. If the read fails, the last known
   * gas price is used; with none yet, it rejects.
   */
  readonly _getGasPriceWei = async (blockNumber: number): Promise<bigint> => {
    if (this.gas && this.gas.blockNumber >= blockNumber) {
      return this.gas.gasPriceWei;
    }
    try {
      const gasPriceWei = await this.ethersSdkService.getGasPrice();
      this.gas = { blockNumber, gasPriceWei };
      return gasPriceWei;
    } catch (err) {
      if (!this.gas) throw err;
      this.logger.warn(
        `eth_gasPrice failed (${(err as Error).message}), using the one from block ${this.gas.blockNumber}`,
      );
      return this.gas.gasPriceWei;
    }
  };

  /**
   * Adds execution quotes to a `SpotPrice`: for each ticket size, what a buy
   * and a sell would fill at against its reserves (constant product with the
   * 0.3% LP fee), with and without the estimated gas. The gas price read is
   * the only I/O; the quotes are in-memory bigint math.
   */
  readonly _withQuotes = async (
    spot: SpotPrice,
  ): Promise<SpotPriceWithQuotes> => {
    const gasPriceWei = await this._getGasPriceWei(spot.blockNumber);
    const { base, quote } = orient(
      BigInt(spot.reserve0),
      BigInt(spot.reserve1),
      this.pair,
    );
    return { ...spot, ...executionQuotes(base, quote, gasPriceWei) };
  };

  /**
   * For use by the SSE controller: the pair's spot price and execution
   * quotes, pushed as the reserves change on chain.
   *
   * On subscribe, it subscribes to `Sync` logs first, then emits a
   * `getReserves` snapshot, so no update falls between the two. Afterwards it
   * emits a `SpotPrice` per `Sync` log. Anything at or before the last
   * emitted position on chain is dropped, so a snapshot that resolves after a
   * newer `Sync` cannot roll the price back.
   *
   * Each `SpotPrice` then gets its quotes (`_withQuotes`) asynchronously,
   * one at a time with `concatMap`, so updates keep their on-chain order and
   * nothing blocks the event loop while the gas price is read.
   *
   * Errors when the WebSocket disconnects or the snapshot (or its quotes)
   * fails. Resubscribe (see `sharedEventSseStream`) to get a fresh snapshot
   * and subscription. A `Sync` log that fails to map is logged and skipped.
   */
  subscribeToSpotPriceForSse(): Observable<SpotPriceWithQuotes> {
    return this.spotPrices().pipe(
      concatMap((spot) =>
        from(this._withQuotes(spot)).pipe(
          catchError((err: Error) => {
            if (spot.source === 'getReserves') throw err;
            this.logger.warn(
              `Skipped quotes for Sync log ${spot.transactionHash}#${spot.logIndex}: ${err.message}`,
            );
            return EMPTY;
          }),
        ),
      ),
    );
  }

  /** Snapshot, then one `SpotPrice` per newer `Sync` log. */
  private spotPrices(): Observable<SpotPrice> {
    return new Observable<SpotPrice>((subscriber) => {
      let last: SpotPrice | undefined;
      const emit = (price: SpotPrice) => {
        if (last && !isAfter(price, last)) return;
        last = price;
        subscriber.next(price);
      };

      const onSync: SyncListener = (reserve0, reserve1, log) => {
        try {
          emit(
            this._toSpotPrice(reserve0, reserve1, { source: 'Sync', ...log }),
          );
        } catch (err) {
          this.logger.warn(
            `Skipped Sync log ${log.transactionHash}#${log.logIndex}: ${(err as Error).message}`,
          );
        }
      };

      const removeDisconnectListener = this.ethersSdkService.onDisconnect(() =>
        subscriber.error(new Error('RPC WebSocket disconnected')),
      );
      this.ethersSdkService
        .onSync(onSync)
        .then(() => this._getSpotPriceJson())
        .then(emit)
        .catch((err: Error) => subscriber.error(err));

      return () => {
        removeDisconnectListener();
        this.ethersSdkService
          .offSync(onSync)
          .catch((err: Error) =>
            this.logger.warn(`Failed to remove Sync listener: ${err.message}`),
          );
      };
    });
  }

  /**
   * Reads the V3 pool's price state (`slot0()` + `liquidity()`) pinned to
   * the latest block, or to `at.blockNumber` after a `Mint`/`Burn`.
   */
  readonly _getV3Snapshot = async (
    at?: { source: 'Mint' | 'Burn' } & PoolLog,
  ): Promise<V3Update> => {
    const blockNumber =
      at?.blockNumber ?? (await this.ethersSdkService.getBlockNumber());
    const state = await this.ethersSdkService.getSlot0(blockNumber);
    return {
      state,
      source: at?.source ?? 'slot0',
      blockNumber,
      transactionHash: at?.transactionHash ?? null,
      logIndex: null,
    };
  };

  /**
   * Runs `compute` against the tick cache, loading whatever tick state it
   * reports missing (pinned to `blockNumber`) and running it again. Starts by
   * loading the bitmap words around `tick` in parallel.
   */
  private async withTicks<T>(
    cache: TickCache,
    source: TickSource,
    tick: number,
    blockNumber: number,
    compute: (ticks: TickData) => T,
  ): Promise<T> {
    if (cache.stale) {
      cache.data = { words: new Map(), liquidityNet: new Map() };
      cache.stale = false;
    }
    const { words, liquidityNet } = cache.data;
    const { wordPos } = bitmapPosition(compress(tick, source.tickSpacing));
    await Promise.all(
      [wordPos - 1, wordPos, wordPos + 1]
        .filter((w) => !words.has(w))
        .map(async (w) => words.set(w, await source.word(w, blockNumber))),
    );
    for (let loads = 0; ; loads++) {
      try {
        return compute(cache.data);
      } catch (err) {
        if (!(err instanceof MissingTickData)) throw err;
        if (loads === MAX_TICK_LOADS) {
          throw new Error(`Needs more than ${MAX_TICK_LOADS} tick reads`);
        }
        const { need } = err;
        if ('wordPos' in need) {
          words.set(need.wordPos, await source.word(need.wordPos, blockNumber));
        } else {
          liquidityNet.set(
            need.tick,
            await source.liquidityNet(need.tick, blockNumber),
          );
        }
      }
    }
  }

  /**
   * Maps a V3 pool state to the DTO: the exact mid price from
   * `sqrtPriceX96`, the tick-spacing bucket and liquidity range around it,
   * and execution quotes per ticket size. Each quote simulates the swap tick
   * by tick in memory (`swapExactInput`), as `UniswapV3Pool.swap` would
   * compute it. The I/O is the gas price and any tick state not yet cached.
   */
  readonly _toV3Quotes = async (
    update: V3Update,
    cache: TickCache,
  ): Promise<V3SpotPriceWithQuotes> => {
    const { state, ...at } = update;
    const { fee, tickSpacing } = this.v3Pool;
    if (state.liquidity === 0n)
      throw new Error('V3 pool has no liquidity in range');
    const gasPriceWei = await this._getGasPriceWei(update.blockNumber);
    const { base, quote } = orient(0n, 0n, this.pair);
    const pool = { ...state, feePips: fee, tickSpacing };
    // The quote token is token0 when pricing token1: a buy pays token0 in.
    const quoteIsToken0 = this.pair.base === 'token1';

    return this.withTicks(
      cache,
      this.v3Ticks,
      state.tick,
      update.blockNumber,
      (ticks) => {
        const quotes = buildExecutionQuotes({
          base,
          quote,
          mid: v3Mid(state.sqrtPriceX96, this.pair),
          lpFeeBps: fee / 100,
          gasPriceWei,
          swap: (side, amountIn) =>
            swapExactInput(
              pool,
              ticks,
              side === 'buy' ? quoteIsToken0 : !quoteIsToken0,
              amountIn,
            ),
        });
        return {
          pool: this.ethersSdkService.v3PoolAddress,
          baseToken: this.baseToken(),
          quoteToken: this.quoteToken(),
          feePips: fee,
          tickSpacing,
          ...priceView(this.pair, state, tickSpacing, ticks),
          ...at,
          timestamp: new Date().toISOString(),
          ...quotes,
        };
      },
    );
  };

  /**
   * For use by the SSE controller: the V3 pool's exact mid price, liquidity
   * range and execution quotes, pushed as its state changes on chain.
   *
   * On subscribe, it subscribes to `Swap`, `Mint` and `Burn` first, then
   * hydrates from `slot0()`, so no update falls between the two. Each `Swap`
   * log carries the new `sqrtPriceX96`, `tick` and `liquidity`. A `Mint` or
   * `Burn` changes initialized ticks (and maybe the in-range liquidity),
   * which no `Swap` reports: it drops the cached tick state and re-reads
   * `slot0()` at its block. Anything not newer on chain than the last
   * emission is dropped.
   *
   * Each update is then mapped with `_toV3Quotes` asynchronously, one at a
   * time with `concatMap`, so updates keep their on-chain order.
   *
   * Errors when the WebSocket disconnects or the start-up read (or its
   * quotes) fails; resubscribe (see `sharedEventSseStream`) for a fresh
   * start with an empty tick cache. A later update that fails is skipped.
   */
  subscribeToV3PriceForSse(): Observable<V3SpotPriceWithQuotes> {
    return defer(() => {
      const cache = emptyTickCache();
      return this.v3Updates(cache).pipe(
        concatMap((update) =>
          from(this._toV3Quotes(update, cache)).pipe(
            catchError((err: Error) => {
              if (update.source === 'slot0') throw err;
              this.logger.warn(
                `Skipped V3 ${update.source} ${update.transactionHash}#${update.logIndex}: ${err.message}`,
              );
              return EMPTY;
            }),
          ),
        ),
      );
    });
  }

  /** `slot0()` snapshot, then one `V3Update` per newer `Swap`, `Mint` or `Burn`. */
  private v3Updates(cache: TickCache): Observable<V3Update> {
    return new Observable<V3Update>((subscriber) => {
      let last: V3Update | undefined;
      const emit = (update: V3Update) => {
        if (last && !isAfter(update, last)) return;
        last = update;
        subscriber.next(update);
      };

      const onSwap: SwapListener = (state, log) =>
        emit({ state, source: 'Swap', ...log });
      const onLiquidityChange: LiquidityChangeListener = (source, log) => {
        cache.stale = true;
        this._getV3Snapshot({ source, ...log }).then(emit, (err: Error) =>
          this.logger.warn(
            `Failed to re-read slot0 after ${source} ${log.transactionHash}: ${err.message}`,
          ),
        );
      };

      const removeDisconnectListener = this.ethersSdkService.onDisconnect(() =>
        subscriber.error(new Error('RPC WebSocket disconnected')),
      );
      this.ethersSdkService
        .onSwap(onSwap)
        .then(() => this.ethersSdkService.onLiquidityChange(onLiquidityChange))
        .then(() => this._getV3Snapshot())
        .then(emit)
        .catch((err: Error) => subscriber.error(err));

      return () => {
        removeDisconnectListener();
        Promise.all([
          this.ethersSdkService.offSwap(onSwap),
          this.ethersSdkService.offLiquidityChange(onLiquidityChange),
        ]).catch((err: Error) =>
          this.logger.warn(`Failed to remove V3 listeners: ${err.message}`),
        );
      };
    });
  }

  /**
   * Reads the V4 pool's price state and fees from `StateView` pinned to the
   * latest block, or to `at.blockNumber` after a `ModifyLiquidity` or
   * `ProtocolFeeUpdated`. The fees read become the ones applied to `Swap`s.
   */
  readonly _getV4Snapshot = async (
    at?: { source: 'ModifyLiquidity' | 'ProtocolFeeUpdated' } & PoolLog,
  ): Promise<V4Update> => {
    const blockNumber =
      at?.blockNumber ?? (await this.ethersSdkService.getBlockNumber());
    const state = await this.ethersSdkService.getV4Slot0(blockNumber);
    this.v4Fees = { lpFee: state.lpFee, protocolFee: state.protocolFee };
    return {
      state,
      source: at?.source ?? 'StateView',
      blockNumber,
      transactionHash: at?.transactionHash ?? null,
      logIndex: null,
    };
  };

  /**
   * Maps a V4 pool state to the DTO: the pool's identity (`PoolKey`,
   * `PoolId`), its fees per direction, the exact mid price from
   * `sqrtPriceX96` with the tick bucket and liquidity range around it, and
   * execution quotes per ticket size, each simulated tick by tick in memory
   * (`swapExactInputV4`) as `Pool.swap` would compute it, protocol fee
   * included. The I/O is the gas price and any tick state not yet cached.
   */
  readonly _toV4Quotes = async (
    update: V4Update,
    cache: TickCache,
  ): Promise<V4SpotPriceWithQuotes> => {
    const { state, ...at } = update;
    const sdk = this.ethersSdkService;
    const { key, id } = sdk.v4Pool;
    if (state.liquidity === 0n)
      throw new Error('V4 pool has no liquidity in range');
    const gasPriceWei = await this._getGasPriceWei(update.blockNumber);
    const { base, quote } = orient(0n, 0n, this.v4Pair);
    const pool = { ...state, tickSpacing: key.tickSpacing };
    // A buy pays the quote token in: currency1 (USDC), so not zeroForOne.
    const buyZeroForOne = this.v4Pair.base === 'token1';
    const fees = (zeroForOne: boolean) => {
      const protocol = protocolFeeFor(state.protocolFee, zeroForOne);
      return { protocol, swap: swapFeeOf(protocol, state.lpFee) };
    };
    const [buyFees, sellFees] = [fees(buyZeroForOne), fees(!buyZeroForOne)];

    return this.withTicks(
      cache,
      this.v4Ticks,
      state.tick,
      update.blockNumber,
      (ticks) => ({
        poolManager: sdk.v4PoolManagerAddress,
        stateView: sdk.v4StateViewAddress,
        poolId: id,
        poolKey: key,
        baseToken: base.symbol,
        quoteToken: quote.symbol,
        tickSpacing: key.tickSpacing,
        lpFeePips: state.lpFee,
        protocolFeePips: { buy: buyFees.protocol, sell: sellFees.protocol },
        swapFeePips: { buy: buyFees.swap, sell: sellFees.swap },
        ...priceView(this.v4Pair, state, key.tickSpacing, ticks),
        ...at,
        timestamp: new Date().toISOString(),
        ...buildExecutionQuotes({
          base,
          quote,
          mid: v3Mid(state.sqrtPriceX96, this.v4Pair),
          lpFeeBps: state.lpFee / 100,
          gasPriceWei,
          swap: (side, amountIn) =>
            swapExactInputV4(
              pool,
              ticks,
              side === 'buy' ? buyZeroForOne : !buyZeroForOne,
              amountIn,
            ),
        }),
      }),
    );
  };

  /**
   * For use by the SSE controller: the V4 pool's exact mid price, liquidity
   * range, fees and execution quotes, pushed as its state changes on chain.
   *
   * On subscribe, it subscribes to the singleton `PoolManager`'s `Swap`,
   * `ModifyLiquidity` and `ProtocolFeeUpdated` logs filtered by the pool's
   * `PoolId` topic first, then hydrates from `StateView`, so no update falls
   * between the two. A `Swap` log carries the new `sqrtPriceX96`, `tick` and
   * `liquidity`; the fees come from the last `StateView` read. A
   * `ModifyLiquidity` that moves liquidity drops the cached ticks and
   * re-reads `StateView` at its block (a zero `liquidityDelta` only
   * collects fees and is ignored); a `ProtocolFeeUpdated` re-reads it too.
   * Anything not newer on chain than the last emission is dropped.
   *
   * Each update is then mapped with `_toV4Quotes` one at a time with
   * `concatMap`, so updates keep their on-chain order.
   *
   * Errors when the WebSocket disconnects or the start-up read (or its
   * quotes) fails; resubscribe (see `sharedEventSseStream`). A later update
   * that fails is skipped.
   */
  subscribeToV4PriceForSse(): Observable<V4SpotPriceWithQuotes> {
    return defer(() => {
      const cache = emptyTickCache();
      return this.v4Updates(cache).pipe(
        concatMap((update) =>
          from(this._toV4Quotes(update, cache)).pipe(
            catchError((err: Error) => {
              if (update.source === 'StateView') throw err;
              this.logger.warn(
                `Skipped V4 ${update.source} ${update.transactionHash}#${update.logIndex}: ${err.message}`,
              );
              return EMPTY;
            }),
          ),
        ),
      );
    });
  }

  /** `StateView` snapshot, then one `V4Update` per newer `Swap` or pool change. */
  private v4Updates(cache: TickCache): Observable<V4Update> {
    return new Observable<V4Update>((subscriber) => {
      let last: V4Update | undefined;
      const emit = (update: V4Update) => {
        if (last && !isAfter(update, last)) return;
        last = update;
        subscriber.next(update);
      };
      const resnapshot = (
        source: 'ModifyLiquidity' | 'ProtocolFeeUpdated',
        log: PoolLog,
      ) =>
        this._getV4Snapshot({ source, ...log }).then(emit, (err: Error) =>
          this.logger.warn(
            `Failed to re-read V4 StateView after ${source} ${log.transactionHash}: ${err.message}`,
          ),
        );

      const onSwap: V4SwapListener = (swap, log) =>
        emit({
          state: {
            sqrtPriceX96: swap.sqrtPriceX96,
            tick: swap.tick,
            liquidity: swap.liquidity,
            ...this.v4Fees,
          },
          source: 'Swap',
          ...log,
        });
      const onPoolChange: V4PoolChangeListener = (change, log) => {
        if (change.event === 'ModifyLiquidity') {
          if (change.liquidityDelta === 0n) return; // fee collection
          cache.stale = true;
        } else {
          this.v4Fees = { ...this.v4Fees, protocolFee: change.protocolFee };
        }
        void resnapshot(change.event, log);
      };

      const removeDisconnectListener = this.ethersSdkService.onDisconnect(() =>
        subscriber.error(new Error('RPC WebSocket disconnected')),
      );
      this.ethersSdkService
        .onV4Swap(onSwap)
        .then(() => this.ethersSdkService.onV4PoolChange(onPoolChange))
        .then(() => this._getV4Snapshot())
        .then(emit)
        .catch((err: Error) => subscriber.error(err));

      return () => {
        removeDisconnectListener();
        Promise.all([
          this.ethersSdkService.offV4Swap(onSwap),
          this.ethersSdkService.offV4PoolChange(onPoolChange),
        ]).catch((err: Error) =>
          this.logger.warn(`Failed to remove V4 listeners: ${err.message}`),
        );
      };
    });
  }

  private baseToken(): string {
    return this.pair[this.pair.base].symbol;
  }

  private quoteToken(): string {
    return this.pair[this.pair.base === 'token0' ? 'token1' : 'token0'].symbol;
  }
}

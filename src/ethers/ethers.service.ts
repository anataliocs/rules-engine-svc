import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { getAddress } from 'ethers';
import { catchError, concatMap, EMPTY, from, Observable } from 'rxjs';
import {
  EthersSdkService,
  SyncListener,
} from '../etherssdk/ethers.sdk.service';
import { SpotPriceWithQuotes } from './dto/execution-quote';
import { SpotPrice } from './dto/spot-price';
import { executionQuotes, formatPrice, Side } from './execution-quotes';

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

/** True when `a` is a later point on chain than `b`. A snapshot (no log index) is the end of its block. */
function isAfter(a: SpotPrice, b: SpotPrice): boolean {
  if (a.blockNumber !== b.blockNumber) return a.blockNumber > b.blockNumber;
  return (a.logIndex ?? Infinity) > (b.logIndex ?? Infinity);
}

@Injectable()
export class EthersService implements OnModuleInit {
  private readonly logger = new Logger(EthersService.name);
  readonly pair: PairSpec = USDC_WETH;

  /** Last gas price read, and the block of the update it was read for. */
  private gas?: { blockNumber: number; gasPriceWei: bigint };

  constructor(private readonly ethersSdkService: EthersSdkService) {}

  /**
   * Refuse to start against a pair whose tokens are not `this.pair`'s:
   * the price would be wrong, inverted or mis-scaled.
   */
  async onModuleInit() {
    const { token0, token1 } = await this.ethersSdkService.getTokens();
    const expected = [this.pair.token0.address, this.pair.token1.address];
    if (
      getAddress(token0) !== expected[0] ||
      getAddress(token1) !== expected[1]
    ) {
      throw new Error(
        `Pair ${this.ethersSdkService.pairAddress} holds ${token0}/${token1}, expected ${this.pair.token0.symbol}/${this.pair.token1.symbol} (${expected.join('/')})`,
      );
    }
    this.logger.log(
      `Ethers spot price feed: ${this.baseToken()}-${this.quoteToken()} from pair ${this.ethersSdkService.pairAddress}`,
    );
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

  private baseToken(): string {
    return this.pair[this.pair.base].symbol;
  }

  private quoteToken(): string {
    return this.pair[this.pair.base === 'token0' ? 'token1' : 'token0'].symbol;
  }
}

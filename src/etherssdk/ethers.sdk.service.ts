import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  Contract,
  ContractEventName,
  ContractEventPayload,
  FetchRequest,
  JsonRpcProvider,
  Network,
  Result,
  WebSocketProvider,
} from 'ethers';

import {
  CONFIG_OPTIONS,
  SdkService,
  SdkServiceBase,
  ServerStatus,
} from '../sdk/sdk.common';
import * as ethersSdkConfig from './ethersSdkConfig';

/**
 * The part of the Uniswap V2 pair ABI this service uses.
 * @see https://docs.uniswap.org/contracts/v2/reference/smart-contracts/pair
 */
export const UNISWAP_V2_PAIR_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'event Sync(uint112 reserve0, uint112 reserve1)',
  'event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)',
  'event Mint(address indexed sender, uint256 amount0, uint256 amount1)',
  'event Burn(address indexed sender, uint256 amount0, uint256 amount1, address indexed to)',
] as const;

/**
 * The part of the Uniswap V3 pool ABI this service uses.
 * @see https://docs.uniswap.org/contracts/v3/reference/core/UniswapV3Pool
 */
export const UNISWAP_V3_POOL_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
  'function tickSpacing() view returns (int24)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
  'function tickBitmap(int16 wordPosition) view returns (uint256)',
  'function ticks(int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)',
  'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)',
  'event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)',
  'event Burn(address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)',
] as const;

/**
 * The part of the Uniswap V4 `PoolManager` ABI this service uses: its
 * events, which carry the pool's `PoolId` as the first indexed topic.
 * @see https://docs.uniswap.org/contracts/v4/reference/core/interfaces/IPoolManager
 */
export const UNISWAP_V4_POOL_MANAGER_ABI = [
  'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)',
  'event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)',
  'event ProtocolFeeUpdated(bytes32 indexed id, uint24 protocolFee)',
] as const;

/**
 * The part of the Uniswap V4 `StateView` lens ABI this service uses. It
 * reads the `PoolManager`'s storage (`extsload`) by `PoolId`.
 * @see https://docs.uniswap.org/contracts/v4/reference/periphery/lens/StateView
 */
export const UNISWAP_V4_STATE_VIEW_ABI = [
  'function poolManager() view returns (address)',
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)',
  'function getTickBitmap(bytes32 poolId, int16 tick) view returns (uint256 tickBitmap)',
  'function getTickLiquidity(bytes32 poolId, int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet)',
] as const;

/**
 * Timeout of one HTTP JSON-RPC request. ethers' default is 5 minutes, which
 * would stall a stream's `concatMap` behind one hung request.
 */
export const HTTP_RPC_TIMEOUT_MS = 10_000;

/** First reconnect delay after the WebSocket closes. It doubles per failed attempt. */
export const RECONNECT_BASE_DELAY_MS = 1000;
/** Upper bound for the reconnect delay. */
export const RECONNECT_MAX_DELAY_MS = 30_000;

export interface PairTokens {
  token0: string;
  token1: string;
}

export interface PairReserves {
  reserve0: bigint;
  reserve1: bigint;
  /** Block timestamp (seconds, mod 2^32) of the pair's last reserve update. */
  blockTimestampLast: number;
}

/** Where a `Sync` log sits on chain. */
export interface SyncLog {
  blockNumber: number;
  transactionHash: string;
  logIndex: number;
}

export type SyncListener = (
  reserve0: bigint,
  reserve1: bigint,
  log: SyncLog,
) => void;

/** Where a pool event log sits on chain. */
export type PoolLog = SyncLog;

export interface V3PoolConfig {
  token0: string;
  token1: string;
  /** Fee in hundredths of a bip: 500 = 0.05% */
  fee: number;
  tickSpacing: number;
}

/** The V3 pool's price state: from `slot0()` + `liquidity()`, or a `Swap` log. */
export interface V3PriceState {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
}

/**
 * What a swap moved, as the pool's balance deltas in raw units: positive
 * into the pool, negative out of it (V3), or the swapper's side of it (V4).
 */
export interface SwapAmounts {
  amount0: bigint;
  amount1: bigint;
}

/** A V3 `Swap`: the pool's price state after it, and the amounts it moved. */
export type SwapListener = (
  swap: V3PriceState & SwapAmounts,
  log: PoolLog,
) => void;

/** A V2 `Swap`: the raw amounts of each token sent in and out. */
export interface V2SwapAmounts {
  amount0In: bigint;
  amount1In: bigint;
  amount0Out: bigint;
  amount1Out: bigint;
}

export type V2SwapListener = (swap: V2SwapAmounts, log: PoolLog) => void;

/** A `Mint` or `Burn`: in-range liquidity or initialized ticks changed. */
export type LiquidityChangeListener = (
  event: 'Mint' | 'Burn',
  log: PoolLog,
) => void;

/** The V4 pool's price state and fees, from `StateView`. */
export interface V4PriceState extends V3PriceState {
  /** `slot0.protocolFee`: two 12-bit fees in pips, `zeroForOne` in the low bits */
  protocolFee: number;
  /** `slot0.lpFee` in pips */
  lpFee: number;
}

/** A V4 `Swap` of the configured pool: the new price state, and the fee it paid. */
export type V4SwapListener = (
  state: V3PriceState & SwapAmounts & { swapFee: number },
  log: PoolLog,
) => void;

/**
 * Something that changes the V4 pool's quotes but not through a `Swap`:
 * `ModifyLiquidity` (initialized ticks, maybe in-range liquidity; a
 * `liquidityDelta` of 0 only collects fees) or `ProtocolFeeUpdated`.
 */
export type V4PoolChangeListener = (
  change:
    | { event: 'ModifyLiquidity'; liquidityDelta: bigint }
    | { event: 'ProtocolFeeUpdated'; protocolFee: number },
  log: PoolLog,
) => void;

/**
 * `WebSocketProvider` that can tell when its subscriptions are live, and
 * whose requests can't become unhandled rejections.
 *
 * ethers sends some requests fire-and-forget: removing the last listener
 * sends `eth_unsubscribe` without handling the result. If the provider is
 * destroyed (shutdown) or the socket drops before the reply, ethers rejects
 * that request and nothing catches it. Callers of `send` still get the
 * rejection; only the unhandled copy is silenced.
 *
 * `contract.on()` resolves once `eth_subscribe` is *sent*, not confirmed.
 * Until the node confirms it, logs mined are not delivered, and a snapshot
 * read over another transport (HTTP) can be answered first: an update in
 * between would be in neither. `subscriptionsConfirmed()` closes that gap.
 */
class GuardedWebSocketProvider extends WebSocketProvider {
  private readonly subscribing = new Set<Promise<unknown>>();

  override send(
    method: string,
    params: Array<unknown> | Record<string, unknown>,
  ): Promise<any> {
    const result = super.send(method, params);
    result.catch(() => undefined);
    if (method === 'eth_subscribe') {
      this.subscribing.add(result);
      result
        .finally(() => this.subscribing.delete(result))
        .catch(() => undefined);
    }
    return result;
  }

  /** Resolves once every `eth_subscribe` sent so far is confirmed by the node. */
  async subscriptionsConfirmed(): Promise<void> {
    await Promise.all([...this.subscribing]);
  }
}

/** An ethers contract event handler: the event's args, then its payload. */
type EventHandler = (...args: unknown[]) => void;

/** One `contract.on(event, handler)` registered for a listener. */
interface Registration {
  contract: ContractName;
  /** An event name, or a topic filter (V4 events filtered by `PoolId`) */
  event: ContractEventName;
  handler: EventHandler;
}

/** The contracts with events on the socket. */
type ContractName = 'pair' | 'pool' | 'poolManager';

/** The contracts reads go to, on the HTTP provider when configured. */
interface Reader {
  provider: JsonRpcProvider | WebSocketProvider;
  pair: Contract;
  pool: Contract;
  stateView: Contract;
}

/** Where the log of an ethers event payload (its last handler arg) sits. */
function logOf(args: unknown[]): PoolLog {
  const { log } = args[args.length - 1] as ContractEventPayload;
  return {
    blockNumber: log.blockNumber,
    transactionHash: log.transactionHash,
    logIndex: log.index,
  };
}

/**
 * ethers v6 wrapper for one Uniswap V2 pair, one Uniswap V3 pool and one
 * Uniswap V4 pool (via the `PoolManager` and `StateView`) over a single
 * WebSocket RPC connection.
 *
 * ethers' `WebSocketProvider` does not reconnect: when the socket closes, its
 * subscriptions stop and its requests never settle. So this service watches
 * the socket itself. On close it marks itself disconnected, tells the
 * `onDisconnect` listeners (who drop their subscriptions), and reconnects with
 * exponential backoff. Calls made while disconnected reject right away.
 */
@Injectable()
export class EthersSdkService
  extends SdkServiceBase<WebSocketProvider>
  implements SdkService
{
  private readonly logger: Logger = new Logger(EthersSdkService.name);

  readonly pairAddress: string;
  readonly v3PoolAddress: string;
  readonly v4PoolManagerAddress: string;
  readonly v4StateViewAddress: string;
  /** The V4 pool: its `PoolKey` and `PoolId` */
  readonly v4Pool: ethersSdkConfig.EthersSdkConfig['v4Pool'];
  private readonly rpcHost: string;

  /**
   * Request/response reads (`eth_call`, `eth_blockNumber`, `eth_gasPrice`)
   * go over HTTP when `httpRpcUrl` is set; subscriptions stay on the socket.
   */
  private http?: Omit<Reader, 'provider'> & { provider: JsonRpcProvider };

  private socket: WebSocket;
  private pair: Contract;
  private pool: Contract;
  private poolManager: Contract;
  private stateView: Contract;
  private network?: Network;
  /** Settles when the current socket's provider has detected its network. */
  private opening?: Promise<void>;

  /** Contract event handlers registered per listener (`onSync`, `onSwap`, ...). */
  private readonly registrations = new Map<object, Registration[]>();
  private readonly disconnectListeners = new Set<() => void>();

  private everConnected = false;
  private shuttingDown = false;
  private reconnectAttempts = 0;
  private reconnectTimer?: NodeJS.Timeout;

  constructor(
    @Inject(CONFIG_OPTIONS)
    private options: ethersSdkConfig.EthersSdkConfig,
  ) {
    super(`Ethers SDK WebSocket provider is not connected.`);
    this.pairAddress = options.pairAddress;
    this.v3PoolAddress = options.v3PoolAddress;
    this.v4PoolManagerAddress = options.v4PoolManagerAddress;
    this.v4StateViewAddress = options.v4StateViewAddress;
    this.v4Pool = options.v4Pool;
    this.rpcHost = new URL(options.wsRpcUrl).host;
  }

  /**
   * The pair's `token0` and `token1` addresses.
   * @see https://docs.uniswap.org/contracts/v2/reference/smart-contracts/pair#token0
   */
  async getTokens(): Promise<PairTokens> {
    const { pair } = this.reader();
    const [token0, token1] = await Promise.all([
      pair.getFunction('token0').staticCall() as Promise<string>,
      pair.getFunction('token1').staticCall() as Promise<string>,
    ]);
    return { token0, token1 };
  }

  /**
   * The pair's reserves as of `blockTag` (default: latest).
   * @see https://docs.uniswap.org/contracts/v2/reference/smart-contracts/pair#getreserves
   */
  async getReserves(blockTag?: number): Promise<PairReserves> {
    const [reserve0, reserve1, blockTimestampLast] = (await this.reader()
      .pair.getFunction('getReserves')
      .staticCall({ blockTag })) as [bigint, bigint, bigint];
    return {
      reserve0,
      reserve1,
      blockTimestampLast: Number(blockTimestampLast),
    };
  }

  /** The latest block number. */
  async getBlockNumber(): Promise<number> {
    return this.reader().provider.getBlockNumber();
  }

  /**
   * The node's suggested gas price in wei (`eth_gasPrice`: base fee plus a
   * priority tip). One request, unlike `getFeeData()`.
   */
  async getGasPrice(): Promise<bigint> {
    const { provider } = this.reader();
    return BigInt((await provider.send('eth_gasPrice', [])) as string);
  }

  /**
   * The V3 pool's tokens, fee tier and tick spacing (immutable).
   * @see https://docs.uniswap.org/contracts/v3/reference/core/interfaces/pool/IUniswapV3PoolImmutables
   */
  async getV3PoolConfig(): Promise<V3PoolConfig> {
    const { pool } = this.reader();
    const call = (name: string) => pool.getFunction(name).staticCall();
    const [token0, token1, fee, tickSpacing] = (await Promise.all([
      call('token0'),
      call('token1'),
      call('fee'),
      call('tickSpacing'),
    ])) as [string, string, bigint, bigint];
    return {
      token0,
      token1,
      fee: Number(fee),
      tickSpacing: Number(tickSpacing),
    };
  }

  /**
   * The V3 pool's price state as of `blockTag` (default: latest): `slot0()`
   * for `sqrtPriceX96` and `tick`, plus the in-range `liquidity()`.
   * @see https://docs.uniswap.org/contracts/v3/reference/core/interfaces/pool/IUniswapV3PoolState#slot0
   */
  async getSlot0(blockTag?: number): Promise<V3PriceState> {
    const { pool } = this.reader();
    const [slot0, liquidity] = (await Promise.all([
      pool.getFunction('slot0').staticCall({ blockTag }),
      pool.getFunction('liquidity').staticCall({ blockTag }),
    ])) as [[bigint, bigint], bigint];
    return {
      sqrtPriceX96: slot0[0],
      tick: Number(slot0[1]),
      liquidity,
    };
  }

  /**
   * One 256-bit word of the V3 pool's `tickBitmap`: bit `i` is set when tick
   * `(wordPos · 256 + i) · tickSpacing` is initialized.
   */
  async getTickBitmap(wordPos: number, blockTag?: number): Promise<bigint> {
    return (await this.reader()
      .pool.getFunction('tickBitmap')
      .staticCall(wordPos, { blockTag })) as bigint;
  }

  /** `liquidityNet` of a V3 tick: in-range liquidity added when crossing it upward. */
  async getTickLiquidityNet(tick: number, blockTag?: number): Promise<bigint> {
    const info = (await this.reader()
      .pool.getFunction('ticks')
      .staticCall(tick, { blockTag })) as [bigint, bigint];
    return info[1];
  }

  /** The `PoolManager` the `StateView` lens reads from. */
  async getV4StateViewPoolManager(): Promise<string> {
    return (await this.reader()
      .stateView.getFunction('poolManager')
      .staticCall()) as string;
  }

  /**
   * The V4 pool's price state and fees as of `blockTag` (default: latest):
   * `StateView.getSlot0(poolId)` plus `getLiquidity(poolId)`. An
   * uninitialized pool reads as all zeros.
   * @see https://docs.uniswap.org/contracts/v4/guides/read-pool-state
   */
  async getV4Slot0(blockTag?: number): Promise<V4PriceState> {
    const { stateView } = this.reader();
    const { id } = this.v4Pool;
    const [slot0, liquidity] = (await Promise.all([
      stateView.getFunction('getSlot0').staticCall(id, { blockTag }),
      stateView.getFunction('getLiquidity').staticCall(id, { blockTag }),
    ])) as [[bigint, bigint, bigint, bigint], bigint];
    return {
      sqrtPriceX96: slot0[0],
      tick: Number(slot0[1]),
      protocolFee: Number(slot0[2]),
      lpFee: Number(slot0[3]),
      liquidity,
    };
  }

  /** One 256-bit word of the V4 pool's tick bitmap (same layout as V3's). */
  async getV4TickBitmap(wordPos: number, blockTag?: number): Promise<bigint> {
    return (await this.reader()
      .stateView.getFunction('getTickBitmap')
      .staticCall(this.v4Pool.id, wordPos, { blockTag })) as bigint;
  }

  /** `liquidityNet` of a V4 tick: in-range liquidity added when crossing it upward. */
  async getV4TickLiquidityNet(
    tick: number,
    blockTag?: number,
  ): Promise<bigint> {
    const info = (await this.reader()
      .stateView.getFunction('getTickLiquidity')
      .staticCall(this.v4Pool.id, tick, { blockTag })) as [bigint, bigint];
    return info[1];
  }

  /**
   * Calls `listener` for every `Sync` log the pair emits, via one
   * `eth_subscribe("logs")` shared by all listeners.
   * The subscription ends when the socket closes (see `onDisconnect`).
   * @see https://docs.uniswap.org/contracts/v2/reference/smart-contracts/pair#sync
   */
  async onSync(listener: SyncListener): Promise<void> {
    await this.listen(listener, 'pair', 'Sync', (...args) =>
      listener(args[0] as bigint, args[1] as bigint, logOf(args)),
    );
  }

  /** Removes a `Sync` listener. A no-op while disconnected. */
  async offSync(listener: SyncListener): Promise<void> {
    await this.unlisten(listener);
  }

  /**
   * Calls `listener` with the amounts of every V2 pair `Swap`.
   * @see https://docs.uniswap.org/contracts/v2/reference/smart-contracts/pair#swap-1
   */
  async onV2Swap(listener: V2SwapListener): Promise<void> {
    await this.listen(listener, 'pair', 'Swap', (...args) =>
      listener(
        {
          amount0In: args[1] as bigint,
          amount1In: args[2] as bigint,
          amount0Out: args[3] as bigint,
          amount1Out: args[4] as bigint,
        },
        logOf(args),
      ),
    );
  }

  /** Removes a V2 `Swap` listener. A no-op while disconnected. */
  async offV2Swap(listener: V2SwapListener): Promise<void> {
    await this.unlisten(listener);
  }

  /** Calls `listener` on every V2 pair `Mint` and `Burn` (liquidity added or removed). */
  async onV2LiquidityChange(listener: LiquidityChangeListener): Promise<void> {
    await this.listen(listener, 'pair', 'Mint', (...args) =>
      listener('Mint', logOf(args)),
    );
    await this.listen(listener, 'pair', 'Burn', (...args) =>
      listener('Burn', logOf(args)),
    );
  }

  /** Removes a V2 `Mint`/`Burn` listener. A no-op while disconnected. */
  async offV2LiquidityChange(listener: LiquidityChangeListener): Promise<void> {
    await this.unlisten(listener);
  }

  /** How many `Sync` listeners the current connection has. */
  async syncListenerCount(): Promise<number> {
    return this.isConnected() ? this.pair.listenerCount('Sync') : 0;
  }

  /**
   * Calls `listener` with the V3 pool's price state after every `Swap`.
   * @see https://docs.uniswap.org/contracts/v3/reference/core/interfaces/pool/IUniswapV3PoolEvents#swap
   */
  async onSwap(listener: SwapListener): Promise<void> {
    await this.listen(listener, 'pool', 'Swap', (...args) =>
      listener(
        {
          amount0: args[2] as bigint,
          amount1: args[3] as bigint,
          sqrtPriceX96: args[4] as bigint,
          liquidity: args[5] as bigint,
          tick: Number(args[6]),
        },
        logOf(args),
      ),
    );
  }

  /** Removes a `Swap` listener. A no-op while disconnected. */
  async offSwap(listener: SwapListener): Promise<void> {
    await this.unlisten(listener);
  }

  /** How many `Swap` listeners the current connection has. */
  async swapListenerCount(): Promise<number> {
    return this.isConnected() ? this.pool.listenerCount('Swap') : 0;
  }

  /**
   * Calls `listener` for every V3 `Mint` and `Burn`: liquidity was added or
   * removed, so initialized ticks (and maybe the in-range liquidity) changed.
   */
  async onLiquidityChange(listener: LiquidityChangeListener): Promise<void> {
    await this.listen(listener, 'pool', 'Mint', (...args) =>
      listener('Mint', logOf(args)),
    );
    await this.listen(listener, 'pool', 'Burn', (...args) =>
      listener('Burn', logOf(args)),
    );
  }

  /** Removes a `Mint`/`Burn` listener. A no-op while disconnected. */
  async offLiquidityChange(listener: LiquidityChangeListener): Promise<void> {
    await this.unlisten(listener);
  }

  /**
   * Calls `listener` after every `Swap` of the configured V4 pool. The
   * `PoolManager` emits the `Swap`s of every V4 pool; the subscription is
   * filtered on the node by the `PoolId` topic, so other pools' never arrive.
   * @see https://docs.uniswap.org/contracts/v4/reference/core/interfaces/IPoolManager#swap
   */
  async onV4Swap(listener: V4SwapListener): Promise<void> {
    await this.listenV4(listener, 'Swap', (args, log) =>
      listener(
        {
          amount0: args.amount0 as bigint,
          amount1: args.amount1 as bigint,
          sqrtPriceX96: args.sqrtPriceX96 as bigint,
          liquidity: args.liquidity as bigint,
          tick: Number(args.tick),
          swapFee: Number(args.fee),
        },
        log,
      ),
    );
  }

  /** Removes a V4 `Swap` listener. A no-op while disconnected. */
  async offV4Swap(listener: V4SwapListener): Promise<void> {
    await this.unlisten(listener);
  }

  /** How many V4 `Swap` listeners the current connection has. */
  async v4SwapListenerCount(): Promise<number> {
    return this.isConnected()
      ? this.poolManager.listenerCount(this.v4Filter('Swap'))
      : 0;
  }

  /**
   * Calls `listener` for every `ModifyLiquidity` and `ProtocolFeeUpdated`
   * of the configured V4 pool (filtered by `PoolId` on the node).
   */
  async onV4PoolChange(listener: V4PoolChangeListener): Promise<void> {
    await this.listenV4(listener, 'ModifyLiquidity', (args, log) =>
      listener(
        {
          event: 'ModifyLiquidity',
          liquidityDelta: args.liquidityDelta as bigint,
        },
        log,
      ),
    );
    await this.listenV4(listener, 'ProtocolFeeUpdated', (args, log) =>
      listener(
        { event: 'ProtocolFeeUpdated', protocolFee: Number(args.protocolFee) },
        log,
      ),
    );
  }

  /** Removes a V4 pool change listener. A no-op while disconnected. */
  async offV4PoolChange(listener: V4PoolChangeListener): Promise<void> {
    await this.unlisten(listener);
  }

  /**
   * Calls `listener` whenever the WebSocket closes unexpectedly. Its
   * subscriptions are gone by then, so re-subscribe once reconnected.
   * Returns a function that removes the listener.
   */
  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  async onModuleInit() {
    this.opening = this.open();
    await this.opening;
    if (this.options.httpRpcUrl) await this.openHttp(this.options.httpRpcUrl);
    const reads = this.options.httpRpcUrl
      ? `HTTP ${new URL(this.options.httpRpcUrl).host}`
      : 'WebSocket';
    this.logger.log(
      `Ethers SDK Status: ${this._rpcServerStatus} - RPC host: ${this.rpcHost} - Reads: ${reads} - Chain id: ${this.network?.chainId} - V2 pair: ${this.pairAddress} - V3 pool: ${this.v3PoolAddress} - V4 PoolManager: ${this.v4PoolManagerAddress} - V4 StateView: ${this.v4StateViewAddress} - V4 PoolId: ${this.v4Pool.id}`,
    );
  }

  async onApplicationShutdown(_signal?: string) {
    this.shuttingDown = true;
    clearTimeout(this.reconnectTimer);
    this.disconnected();
    this.registrations.clear();
    this.http?.provider.destroy();
    // Undefined when shut down before onModuleInit opened the socket.
    await this._rpcServer?.destroy();
    this.logger.log(`Closing Ethers SDK WebSocket provider: ${_signal}`);
  }

  private isConnected(): boolean {
    return this._rpcServerStatus === ServerStatus.Connected;
  }

  /**
   * The provider and contracts for reads: HTTP when configured, else the
   * socket's. Rejects at once while the socket is down either way, since
   * the streams resubscribe after a reconnect.
   */
  private reader(): Reader {
    this.checkServerStarted();
    return (
      this.http ?? {
        provider: this._rpcServer,
        pair: this.pair,
        pool: this.pool,
        stateView: this.stateView,
      }
    );
  }

  /**
   * Registers `handle` for a `PoolManager` event of the configured pool.
   * Subscribed through a topic filter, ethers hands the handler only the
   * raw log, not decoded args (a payload alone, `args.length === 1`), so
   * the log is decoded here with the `PoolManager` ABI. A log that doesn't
   * decode as `event` is logged and dropped.
   */
  private async listenV4(
    listener: object,
    event: string,
    handle: (args: Result, log: PoolLog) => void,
  ): Promise<void> {
    await this.listen(
      listener,
      'poolManager',
      this.v4Filter(event),
      (...args) => {
        const { log } = args[args.length - 1] as ContractEventPayload;
        const parsed = this.poolManager.interface.parseLog(log);
        if (parsed?.name !== event) {
          this.logger.warn(
            `Dropped a PoolManager log that is not a ${event}: ${log.transactionHash}#${log.index}`,
          );
          return;
        }
        handle(parsed.args, logOf(args));
      },
    );
  }

  /** A V4 `PoolManager` event filtered to the configured pool's `PoolId` topic. */
  private v4Filter(event: string): ContractEventName {
    return this.poolManager.filters[event](this.v4Pool.id);
  }

  /**
   * Builds the HTTP read provider on the socket's network: one request per
   * call (`batchMaxCount: 1`, so one method's failure can't fail unrelated
   * calls batched with it), a `HTTP_RPC_TIMEOUT_MS` timeout, and no chain-id
   * polling (`staticNetwork`). Refuses a node on another chain.
   */
  private async openHttp(url: string): Promise<void> {
    const request = new FetchRequest(url);
    request.timeout = HTTP_RPC_TIMEOUT_MS;
    const provider = new JsonRpcProvider(request, this.network, {
      staticNetwork: this.network,
      batchMaxCount: 1,
    });
    const chainId = BigInt((await provider.send('eth_chainId', [])) as string);
    if (chainId !== this.network?.chainId) {
      provider.destroy();
      throw new Error(
        `HTTP RPC ${new URL(url).host} is on chain ${chainId}, the WebSocket on ${this.network?.chainId}`,
      );
    }
    this.http = {
      provider,
      pair: new Contract(this.pairAddress, UNISWAP_V2_PAIR_ABI, provider),
      pool: new Contract(this.v3PoolAddress, UNISWAP_V3_POOL_ABI, provider),
      stateView: this.stateViewOn(provider),
    };
  }

  private stateViewOn(provider: JsonRpcProvider | WebSocketProvider) {
    return new Contract(
      this.v4StateViewAddress,
      UNISWAP_V4_STATE_VIEW_ABI,
      provider,
    );
  }

  /** The socket's contract with events, rejecting at once while disconnected. */
  private liveContract(name: ContractName): Contract {
    this.checkServerStarted();
    return this[name];
  }

  /**
   * Registers `handler` for `event` on the pair or pool on behalf of
   * `listener`, and resolves once the node has confirmed the subscription;
   * `unlisten(listener)` removes all of the listener's handlers.
   */
  private async listen(
    listener: object,
    contract: Registration['contract'],
    event: ContractEventName,
    handler: EventHandler,
  ): Promise<void> {
    const target = this.liveContract(contract);
    const registrations = this.registrations.get(listener) ?? [];
    registrations.push({ contract, event, handler });
    this.registrations.set(listener, registrations);
    await target.on(event, handler);
    // Live on the node before the caller takes its snapshot.
    await (
      this._rpcServer as GuardedWebSocketProvider
    ).subscriptionsConfirmed();
  }

  /** Removes `listener`'s handlers. A no-op while disconnected. */
  private async unlisten(listener: object): Promise<void> {
    const registrations = this.registrations.get(listener) ?? [];
    this.registrations.delete(listener);
    if (!this.isConnected()) return;
    for (const { contract, event, handler } of registrations) {
      await this[contract].off(event, handler);
    }
  }

  /**
   * Opens a socket and builds a provider plus the contracts on it.
   * Resolves once the network is detected; rejects if the socket closes first.
   */
  private open(): Promise<void> {
    const socket = new WebSocket(this.options.wsRpcUrl);
    const provider = new GuardedWebSocketProvider(socket);
    this.socket = socket;
    this._rpcServer = provider;
    this.pair = new Contract(this.pairAddress, UNISWAP_V2_PAIR_ABI, provider);
    this.pool = new Contract(this.v3PoolAddress, UNISWAP_V3_POOL_ABI, provider);
    this.poolManager = new Contract(
      this.v4PoolManagerAddress,
      UNISWAP_V4_POOL_MANAGER_ABI,
      provider,
    );
    this.stateView = this.stateViewOn(provider);

    const opening = new Promise<void>((resolve, reject) => {
      socket.addEventListener('close', (event) => {
        reject(
          new Error(`WebSocket to ${this.rpcHost} closed (${event.code})`),
        );
        this.handleClose(socket, provider, event.code);
      });
      provider.getNetwork().then((network) => {
        if (socket !== this.socket) return;
        this.network = network;
        this.everConnected = true;
        this.reconnectAttempts = 0;
        this.connected();
        resolve();
      }, reject);
    });
    opening.catch(() => undefined); // onModuleInit reports a failed first open
    return opening;
  }

  private handleClose(
    socket: WebSocket,
    provider: WebSocketProvider,
    code: number,
  ) {
    if (this.shuttingDown || socket !== this.socket) return;
    this.disconnected();
    this.registrations.clear();
    void provider.destroy();
    // A failed first open fails the boot (onModuleInit) instead of retrying.
    if (!this.everConnected) return;

    this.logger.warn(`WebSocket to ${this.rpcHost} closed (${code})`);
    this.disconnectListeners.forEach((listener) => listener());

    const delay = Math.min(
      RECONNECT_BASE_DELAY_MS * 2 ** this.reconnectAttempts++,
      RECONNECT_MAX_DELAY_MS,
    );
    this.logger.log(`Reconnecting to ${this.rpcHost} in ${delay} ms`);
    this.reconnectTimer = setTimeout(() => {
      this.opening = this.open();
      this.opening.then(
        () => this.logger.log(`Reconnected to ${this.rpcHost}`),
        () => undefined, // the next close schedules another attempt
      );
    }, delay);
  }
}

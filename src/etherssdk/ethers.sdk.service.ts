import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  Contract,
  ContractEventPayload,
  FetchRequest,
  JsonRpcProvider,
  Network,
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

export type SwapListener = (state: V3PriceState, log: PoolLog) => void;

/** A `Mint` or `Burn`: in-range liquidity or initialized ticks changed. */
export type LiquidityChangeListener = (
  event: 'Mint' | 'Burn',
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
  contract: 'pair' | 'pool';
  event: string;
  handler: EventHandler;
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
 * ethers v6 wrapper for one Uniswap V2 pair and one Uniswap V3 pool over a
 * single WebSocket RPC connection.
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
  private readonly rpcHost: string;

  /**
   * Request/response reads (`eth_call`, `eth_blockNumber`, `eth_gasPrice`)
   * go over HTTP when `httpRpcUrl` is set; subscriptions stay on the socket.
   */
  private http?: { provider: JsonRpcProvider; pair: Contract; pool: Contract };

  private socket: WebSocket;
  private pair: Contract;
  private pool: Contract;
  private network?: Network;
  /** Settles when the current socket's provider has detected its network. */
  private opening: Promise<void>;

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
    this.rpcHost = new URL(options.wsRpcUrl).host;
    this.opening = this.open();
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
   * Calls `listener` whenever the WebSocket closes unexpectedly. Its
   * subscriptions are gone by then, so re-subscribe once reconnected.
   * Returns a function that removes the listener.
   */
  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  async onModuleInit() {
    await this.opening;
    if (this.options.httpRpcUrl) await this.openHttp(this.options.httpRpcUrl);
    const reads = this.options.httpRpcUrl
      ? `HTTP ${new URL(this.options.httpRpcUrl).host}`
      : 'WebSocket';
    this.logger.log(
      `Ethers SDK Status: ${this._rpcServerStatus} - RPC host: ${this.rpcHost} - Reads: ${reads} - Chain id: ${this.network?.chainId} - V2 pair: ${this.pairAddress} - V3 pool: ${this.v3PoolAddress}`,
    );
  }

  async onApplicationShutdown(_signal?: string) {
    this.shuttingDown = true;
    clearTimeout(this.reconnectTimer);
    this.disconnected();
    this.registrations.clear();
    this.http?.provider.destroy();
    await this._rpcServer.destroy();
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
  private reader(): {
    provider: JsonRpcProvider | WebSocketProvider;
    pair: Contract;
    pool: Contract;
  } {
    this.checkServerStarted();
    return (
      this.http ?? {
        provider: this._rpcServer,
        pair: this.pair,
        pool: this.pool,
      }
    );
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
    };
  }

  private connectedPair(): Contract {
    this.checkServerStarted();
    return this.pair;
  }

  private connectedPool(): Contract {
    this.checkServerStarted();
    return this.pool;
  }

  /**
   * Registers `handler` for `event` on the pair or pool on behalf of
   * `listener`, and resolves once the node has confirmed the subscription;
   * `unlisten(listener)` removes all of the listener's handlers.
   */
  private async listen(
    listener: object,
    contract: Registration['contract'],
    event: string,
    handler: EventHandler,
  ): Promise<void> {
    const target =
      contract === 'pair' ? this.connectedPair() : this.connectedPool();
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
      await (contract === 'pair' ? this.pair : this.pool).off(event, handler);
    }
  }

  /**
   * Opens a socket and builds a provider plus pair and pool contracts on it.
   * Resolves once the network is detected; rejects if the socket closes first.
   */
  private open(): Promise<void> {
    const socket = new WebSocket(this.options.wsRpcUrl);
    const provider = new GuardedWebSocketProvider(socket);
    this.socket = socket;
    this._rpcServer = provider;
    this.pair = new Contract(this.pairAddress, UNISWAP_V2_PAIR_ABI, provider);
    this.pool = new Contract(this.v3PoolAddress, UNISWAP_V3_POOL_ABI, provider);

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

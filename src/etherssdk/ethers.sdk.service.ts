import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  Contract,
  ContractEventPayload,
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

/**
 * `WebSocketProvider` whose requests can't become unhandled rejections.
 *
 * ethers sends some requests fire-and-forget: removing the last listener
 * sends `eth_unsubscribe` without handling the result. If the provider is
 * destroyed (shutdown) or the socket drops before the reply, ethers rejects
 * that request and nothing catches it. Callers of `send` still get the
 * rejection; only the unhandled copy is silenced.
 */
class GuardedWebSocketProvider extends WebSocketProvider {
  override send(
    method: string,
    params: Array<unknown> | Record<string, unknown>,
  ): Promise<any> {
    const result = super.send(method, params);
    result.catch(() => undefined);
    return result;
  }
}

type SyncHandler = (
  reserve0: bigint,
  reserve1: bigint,
  payload: ContractEventPayload,
) => void;

/**
 * ethers v6 wrapper for one Uniswap V2 pair over a WebSocket RPC connection.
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
  private readonly rpcHost: string;

  private socket: WebSocket;
  private pair: Contract;
  private network?: Network;
  /** Settles when the current socket's provider has detected its network. */
  private opening: Promise<void>;

  private readonly syncHandlers = new Map<SyncListener, SyncHandler>();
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
    this.rpcHost = new URL(options.wsRpcUrl).host;
    this.opening = this.open();
  }

  /**
   * The pair's `token0` and `token1` addresses.
   * @see https://docs.uniswap.org/contracts/v2/reference/smart-contracts/pair#token0
   */
  async getTokens(): Promise<PairTokens> {
    const pair = this.connectedPair();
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
    const [reserve0, reserve1, blockTimestampLast] = (await this.connectedPair()
      .getFunction('getReserves')
      .staticCall({ blockTag })) as [bigint, bigint, bigint];
    return {
      reserve0,
      reserve1,
      blockTimestampLast: Number(blockTimestampLast),
    };
  }

  /** The latest block number. */
  async getBlockNumber(): Promise<number> {
    this.checkServerStarted();
    return this._rpcServer.getBlockNumber();
  }

  /**
   * The node's suggested gas price in wei (`eth_gasPrice`: base fee plus a
   * priority tip). One request, unlike `getFeeData()`.
   */
  async getGasPrice(): Promise<bigint> {
    this.checkServerStarted();
    return BigInt((await this._rpcServer.send('eth_gasPrice', [])) as string);
  }

  /**
   * Calls `listener` for every `Sync` log the pair emits, via one
   * `eth_subscribe("logs")` shared by all listeners.
   * The subscription ends when the socket closes (see `onDisconnect`).
   * @see https://docs.uniswap.org/contracts/v2/reference/smart-contracts/pair#sync
   */
  async onSync(listener: SyncListener): Promise<void> {
    const pair = this.connectedPair();
    const handler: SyncHandler = (reserve0, reserve1, { log }) =>
      listener(reserve0, reserve1, {
        blockNumber: log.blockNumber,
        transactionHash: log.transactionHash,
        logIndex: log.index,
      });
    this.syncHandlers.set(listener, handler);
    await pair.on('Sync', handler);
  }

  /** Removes a `Sync` listener. A no-op while disconnected. */
  async offSync(listener: SyncListener): Promise<void> {
    const handler = this.syncHandlers.get(listener);
    this.syncHandlers.delete(listener);
    if (handler && this.isConnected()) await this.pair.off('Sync', handler);
  }

  /** How many `Sync` listeners the current connection has. */
  async syncListenerCount(): Promise<number> {
    return this.isConnected() ? this.pair.listenerCount('Sync') : 0;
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
    this.logger.log(
      `Ethers SDK Status: ${this._rpcServerStatus} - RPC host: ${this.rpcHost} - Chain id: ${this.network?.chainId} - Pair: ${this.pairAddress}`,
    );
  }

  async onApplicationShutdown(_signal?: string) {
    this.shuttingDown = true;
    clearTimeout(this.reconnectTimer);
    this.disconnected();
    this.syncHandlers.clear();
    await this._rpcServer.destroy();
    this.logger.log(`Closing Ethers SDK WebSocket provider: ${_signal}`);
  }

  private isConnected(): boolean {
    return this._rpcServerStatus === ServerStatus.Connected;
  }

  private connectedPair(): Contract {
    this.checkServerStarted();
    return this.pair;
  }

  /**
   * Opens a socket and builds a provider and pair contract on it. Resolves
   * once the network is detected; rejects if the socket closes first.
   */
  private open(): Promise<void> {
    const socket = new WebSocket(this.options.wsRpcUrl);
    const provider = new GuardedWebSocketProvider(socket);
    this.socket = socket;
    this._rpcServer = provider;
    this.pair = new Contract(this.pairAddress, UNISWAP_V2_PAIR_ABI, provider);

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
    this.syncHandlers.clear();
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

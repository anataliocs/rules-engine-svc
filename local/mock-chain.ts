import {
  id,
  Interface,
  parseUnits,
  toBeHex,
  ZeroHash as ZERO_HASH,
  zeroPadValue,
} from 'ethers';
import { readFileSync } from 'node:fs';
import { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

import {
  ETH_USDC,
  UNISWAP_V2_USDC_WETH_PAIR,
  UNISWAP_V3_USDC_WETH_POOL,
  UNISWAP_V4_POOL_MANAGER,
  UNISWAP_V4_STATE_VIEW,
  USDC_WETH,
  v3Price,
} from '../src/ethers/ethers.service';
import { getAmountOut } from '../src/ethers/execution-quotes';
import { getSqrtRatioAtTick } from '../src/ethers/uniswap-v3-math';
import {
  UNISWAP_V2_PAIR_ABI,
  UNISWAP_V3_POOL_ABI,
  UNISWAP_V4_POOL_MANAGER_ABI,
  UNISWAP_V4_STATE_VIEW_ABI,
} from '../src/etherssdk/ethers.sdk.service';

/**
 * Local stand-in for an Ethereum mainnet JSON-RPC node over WebSocket.
 *
 * It serves the Uniswap contracts the app reads, at their mainnet addresses,
 * hydrated from the pool state recorded in `src/ethers/__fixtures__`: the V2
 * USDC/WETH pair, the V3 USDC/WETH 0.05% pool and the V4 ETH/USDC pool
 * (`StateView` reads, `PoolManager` logs). It answers the calls the app
 * makes (`eth_chainId`, `eth_blockNumber`, `eth_gasPrice`, `eth_call`,
 * `eth_subscribe`/`eth_unsubscribe` for logs) and mines a block every
 * `eventMs` with ABI-encoded logs, following `MOCK_CHAIN_ROUND`: swaps of
 * 100 to 20,000 USDC on each pool (V2: `Sync` then `Swap` in one
 * transaction, against the reserves; V3/V4: `Swap` with amounts at the
 * pool's price after its fee), and now and then liquidity added (V2 `Sync` +
 * `Mint`, V3 `Mint`, V4 `ModifyLiquidity`), which trades nothing. Prices and
 * trades are synthetic.
 *
 * Swaps stay inside the current tick-spacing bucket, where no initialized
 * tick is crossed, so the in-range liquidity they report stays true to the
 * recorded tick data the quotes are simulated against.
 */
export interface MockChainOptions {
  /** `0` picks a free port */
  port: number;
  /** Push the next event every `eventMs`; `0` pushes only on `emit()` */
  eventMs?: number;
  log?: (message: string) => void;
}

/** What the mock chain can mine: a trade, or liquidity added (no trade). */
export type MockChainEvent =
  'v2Swap' | 'v2Mint' | 'v3Swap' | 'v3Mint' | 'v4Swap' | 'v4ModifyLiquidity';

/** The events mined in turn, every `eventMs`: mostly trades. */
export const MOCK_CHAIN_ROUND: readonly MockChainEvent[] = [
  'v2Swap',
  'v3Swap',
  'v4Swap',
  'v2Swap',
  'v3Swap',
  'v4Swap',
  'v2Mint',
  'v3Mint',
  'v4ModifyLiquidity',
];

export interface MockChain {
  /** e.g. `ws://127.0.0.1:8545`: `ETHERS_WS_RPC_URL` */
  url: string;
  /** Mines a block with one event and pushes it to matching subscriptions */
  emit(event: MockChainEvent): void;
  blockNumber(): number;
  close(): Promise<void>;
}

interface RecordedPool {
  poolId?: string;
  state: {
    sqrtPriceX96: string;
    tick: number;
    liquidity: string;
    protocolFee?: number;
    lpFee?: number;
  };
  words: Record<string, string>;
  liquidityNet: Record<string, string>;
}

interface PoolState {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
}

interface RpcRequest {
  id: number | string | null;
  method: string;
  params?: unknown[];
}

interface LogFilter {
  address?: string | string[];
  topics?: (string | string[] | null)[];
}

interface EncodedLog {
  address: string;
  data: string;
  topics: readonly string[];
}

interface RpcLog {
  address: string;
  topics: readonly string[];
  data: string;
  blockNumber: string;
  blockHash: string;
  transactionHash: string;
  transactionIndex: string;
  logIndex: string;
  removed: boolean;
}

const FIXTURES = join(__dirname, '..', 'src', 'ethers', '__fixtures__');
const TICK_SPACING = 10;
/** The recorded V2 reserves: 1667.135151 USDC per WETH. */
const V2_RESERVES = { r0: 8305330471917n, r1: 4981797943927775195160n };
const GAS_PRICE_WEI = 2n * 10n ** 9n;
const FIRST_BLOCK = 26531503;

const recorded = (file: string) =>
  JSON.parse(readFileSync(join(FIXTURES, file), 'utf8')) as RecordedPool;
const toMap = (entries: Record<string, string>) =>
  new Map(Object.entries(entries).map(([k, v]) => [Number(k), BigInt(v)]));
const tickInfo = (net: bigint) => ({ gross: net < 0n ? -net : net, net });

/** A random price in the current tick-spacing bucket, and its tick. */
function moveWithinBucket(pool: PoolState) {
  const lower = Math.floor(pool.tick / TICK_SPACING) * TICK_SPACING;
  const tick = lower + Math.floor(Math.random() * TICK_SPACING);
  const lo = getSqrtRatioAtTick(tick);
  const hi = getSqrtRatioAtTick(tick + 1);
  pool.sqrtPriceX96 =
    lo + ((hi - lo) * BigInt(1 + Math.floor(Math.random() * 998))) / 1000n;
  pool.tick = tick;
}

/** A random order: a buy or a sell of 100 to 20,000 USDC (raw). */
function randomOrder(): { buy: boolean; usdc: bigint } {
  return {
    buy: Math.random() < 0.5,
    usdc: BigInt(Math.round((100 + Math.random() * 19_900) * 1e6)),
  };
}

/**
 * The raw ETH side of `order` at `price` (USDC per ETH), with a `feePips`
 * fee on the input: a buy's USDC in pays it, a sell's ETH in does.
 */
function ethAt(
  { buy, usdc }: { buy: boolean; usdc: bigint },
  price: string,
  feePips: number,
): bigint {
  const atMid = (usdc * 10n ** 18n) / parseUnits(price, 6);
  const fee = BigInt(feePips);
  return buy
    ? (atMid * (1_000_000n - fee)) / 1_000_000n
    : (atMid * 1_000_000n) / (1_000_000n - fee);
}

function matches(filter: LogFilter, log: RpcLog): boolean {
  const addresses = ([] as string[]).concat(filter.address ?? []);
  if (
    addresses.length > 0 &&
    !addresses.some((a) => a.toLowerCase() === log.address.toLowerCase())
  ) {
    return false;
  }
  return (filter.topics ?? []).every(
    (topic, i) =>
      topic === null ||
      ([] as string[])
        .concat(topic)
        .some((t) => t.toLowerCase() === log.topics[i]?.toLowerCase()),
  );
}

export async function startMockChain({
  port,
  eventMs = 0,
  log = () => undefined,
}: MockChainOptions): Promise<MockChain> {
  const pairAbi = new Interface(UNISWAP_V2_PAIR_ABI);
  const poolAbi = new Interface(UNISWAP_V3_POOL_ABI);
  const poolManagerAbi = new Interface(UNISWAP_V4_POOL_MANAGER_ABI);
  const stateViewAbi = new Interface(UNISWAP_V4_STATE_VIEW_ABI);

  const v3 = recorded('uniswap-v3-usdc-weth-pool.json');
  const v4 = recorded('uniswap-v4-eth-usdc-pool.json');
  const v4PoolId = v4.poolId!;
  const v3Words = toMap(v3.words);
  const v3Net = toMap(v3.liquidityNet);
  const v4Words = toMap(v4.words);
  const v4Net = toMap(v4.liquidityNet);
  const poolState = ({ state }: RecordedPool): PoolState => ({
    sqrtPriceX96: BigInt(state.sqrtPriceX96),
    tick: state.tick,
    liquidity: BigInt(state.liquidity),
  });

  let block = FIRST_BLOCK;
  const v2 = { ...V2_RESERVES };
  const v3State = poolState(v3);
  const v4State = {
    ...poolState(v4),
    protocolFee: v4.state.protocolFee ?? 0,
    lpFee: v4.state.lpFee ?? 500,
  };

  /** `eth_call` results by contract, as the ABI's return values. */
  const contracts: Record<
    string,
    { abi: Interface; call: (name: string, args: unknown[]) => unknown[] }
  > = {
    [UNISWAP_V2_USDC_WETH_PAIR.toLowerCase()]: {
      abi: pairAbi,
      call: (name) => {
        if (name === 'token0') return [USDC_WETH.token0.address];
        if (name === 'token1') return [USDC_WETH.token1.address];
        return [v2.r0, v2.r1, Math.floor(Date.now() / 1000)]; // getReserves
      },
    },
    [UNISWAP_V3_USDC_WETH_POOL.toLowerCase()]: {
      abi: poolAbi,
      call: (name, args) => {
        switch (name) {
          case 'token0':
            return [USDC_WETH.token0.address];
          case 'token1':
            return [USDC_WETH.token1.address];
          case 'fee':
            return [500];
          case 'tickSpacing':
            return [TICK_SPACING];
          case 'slot0':
            return [v3State.sqrtPriceX96, v3State.tick, 0, 1, 1, 0, true];
          case 'liquidity':
            return [v3State.liquidity];
          case 'tickBitmap':
            return [v3Words.get(Number(args[0])) ?? 0n];
          default: {
            // ticks(tick)
            const { gross, net } = tickInfo(v3Net.get(Number(args[0])) ?? 0n);
            return [gross, net, 0, 0, 0, 0, 0, net !== 0n];
          }
        }
      },
    },
    [UNISWAP_V4_STATE_VIEW.toLowerCase()]: {
      abi: stateViewAbi,
      call: (name, args) => {
        const known = args[0] === v4PoolId;
        switch (name) {
          case 'poolManager':
            return [UNISWAP_V4_POOL_MANAGER];
          case 'getSlot0':
            return known
              ? [
                  v4State.sqrtPriceX96,
                  v4State.tick,
                  v4State.protocolFee,
                  v4State.lpFee,
                ]
              : [0n, 0, 0, 0];
          case 'getLiquidity':
            return [known ? v4State.liquidity : 0n];
          case 'getTickBitmap':
            return [known ? (v4Words.get(Number(args[1])) ?? 0n) : 0n];
          default: {
            // getTickLiquidity(poolId, tick)
            const { gross, net } = tickInfo(
              known ? (v4Net.get(Number(args[1])) ?? 0n) : 0n,
            );
            return [gross, net];
          }
        }
      },
    },
  };

  const ethCall = ({ to, data }: { to: string; data: string }): string => {
    const contract = contracts[to.toLowerCase()];
    if (!contract) throw new Error(`execution reverted: no contract at ${to}`);
    const tx = contract.abi.parseTransaction({ data });
    if (!tx) throw new Error(`execution reverted: unknown selector`);
    return contract.abi.encodeFunctionResult(
      tx.fragment,
      contract.call(tx.name, [...tx.args]),
    );
  };

  const subscriptions = new Map<string, { ws: WebSocket; filter: LogFilter }>();
  let nextSubscription = 1;

  const rpc = (
    ws: WebSocket,
    { id: rpcId, method, params = [] }: RpcRequest,
  ) => {
    const result = (value: unknown) => ({
      jsonrpc: '2.0',
      id: rpcId,
      result: value,
    });
    try {
      switch (method) {
        case 'eth_chainId':
          return result('0x1');
        case 'net_version':
          return result('1');
        case 'eth_blockNumber':
          return result(toBeHex(block));
        case 'eth_gasPrice':
          return result(toBeHex(GAS_PRICE_WEI));
        case 'eth_call':
          return result(ethCall(params[0] as { to: string; data: string }));
        case 'eth_subscribe': {
          if (params[0] !== 'logs') {
            throw new Error(`unsupported subscription ${String(params[0])}`);
          }
          const subscription = toBeHex(nextSubscription++);
          const filter = (params[1] ?? {}) as LogFilter;
          subscriptions.set(subscription, { ws, filter });
          log(
            `chain eth_subscribe logs of ${String(filter.address)} -> ${subscription}`,
          );
          return result(subscription);
        }
        case 'eth_unsubscribe':
          log(`chain eth_unsubscribe ${String(params[0])}`);
          return result(subscriptions.delete(String(params[0])));
        default:
          throw new Error(`the mock chain does not support ${method}`);
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32000, message: (err as Error).message },
      };
    }
  };

  /** Mines a block with one transaction holding `logs`, in order, and pushes them. */
  const mine = (label: string, logs: EncodedLog[]) => {
    block += 1;
    const transactionHash = id(`tx ${block} ${label}`);
    let delivered = 0;
    logs.forEach(({ address, data, topics }, logIndex) => {
      const rpcLog: RpcLog = {
        address,
        topics,
        data,
        blockNumber: toBeHex(block),
        blockHash: id(`block ${block}`),
        transactionHash,
        transactionIndex: '0x0',
        logIndex: toBeHex(logIndex),
        removed: false,
      };
      for (const [subscription, { ws, filter }] of subscriptions) {
        if (ws.readyState !== WebSocket.OPEN || !matches(filter, rpcLog)) {
          continue;
        }
        ws.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'eth_subscription',
            params: { subscription, result: rpcLog },
          }),
        );
        delivered++;
      }
    });
    if (delivered > 0) {
      log(`chain block ${block}: ${label} -> ${delivered} log(s) delivered`);
    }
  };

  const someone = zeroPadValue('0x01', 20);
  const pair = (name: string, values: unknown[]): EncodedLog => ({
    address: UNISWAP_V2_USDC_WETH_PAIR,
    ...pairAbi.encodeEventLog(name, values),
  });
  const v3Log = (name: string, values: unknown[]): EncodedLog => ({
    address: UNISWAP_V3_USDC_WETH_POOL,
    ...poolAbi.encodeEventLog(name, values),
  });
  const v4Log = (name: string, values: unknown[]): EncodedLog => ({
    address: UNISWAP_V4_POOL_MANAGER,
    ...poolManagerAbi.encodeEventLog(name, values),
  });

  const emit = (event: MockChainEvent) => {
    switch (event) {
      case 'v2Swap': {
        // A trade against the reserves (constant product, 0.3% fee): the
        // pair emits Sync, then Swap, in the same transaction.
        const { buy, usdc } = randomOrder();
        if (buy) {
          const wethOut = getAmountOut(usdc, v2.r0, v2.r1);
          v2.r0 += usdc;
          v2.r1 -= wethOut;
          return mine('V2 Swap', [
            pair('Sync', [v2.r0, v2.r1]),
            pair('Swap', [someone, usdc, 0n, 0n, wethOut, someone]),
          ]);
        }
        const wethIn = (usdc * v2.r1) / v2.r0;
        const usdcOut = getAmountOut(wethIn, v2.r1, v2.r0);
        v2.r1 += wethIn;
        v2.r0 -= usdcOut;
        return mine('V2 Swap', [
          pair('Sync', [v2.r0, v2.r1]),
          pair('Swap', [someone, 0n, wethIn, usdcOut, 0n, someone]),
        ]);
      }
      case 'v2Mint': {
        // 0.1% more liquidity on both sides: the price doesn't move.
        const [a0, a1] = [v2.r0 / 1000n, v2.r1 / 1000n];
        v2.r0 += a0;
        v2.r1 += a1;
        return mine('V2 Mint', [
          pair('Sync', [v2.r0, v2.r1]),
          pair('Mint', [someone, a0, a1]),
        ]);
      }
      case 'v3Swap': {
        moveWithinBucket(v3State);
        const order = randomOrder();
        const { buy, usdc } = order;
        const eth = ethAt(order, v3Price(v3State.sqrtPriceX96, USDC_WETH), 500);
        // V3 amounts are the pool's deltas (positive in): USDC is token0.
        return mine('V3 Swap', [
          v3Log('Swap', [
            someone,
            someone,
            buy ? usdc : -usdc,
            buy ? -eth : eth,
            v3State.sqrtPriceX96,
            v3State.liquidity,
            v3State.tick,
          ]),
        ]);
      }
      case 'v3Mint': {
        // Out of range: in-range liquidity, and so the price state, is unchanged.
        const tickLower = v3State.tick + 1000 * TICK_SPACING;
        return mine('V3 Mint', [
          v3Log('Mint', [
            someone,
            someone,
            tickLower,
            tickLower + 100 * TICK_SPACING,
            10n ** 15n,
            10n ** 9n,
            0n,
          ]),
        ]);
      }
      case 'v4Swap': {
        moveWithinBucket(v4State);
        const order = randomOrder();
        const { buy, usdc } = order;
        const eth = ethAt(order, v3Price(v4State.sqrtPriceX96, ETH_USDC), 625);
        // V4 amounts are the swapper's deltas (negative paid): ETH is currency0.
        return mine('V4 Swap', [
          v4Log('Swap', [
            v4PoolId,
            someone,
            buy ? eth : -eth,
            buy ? -usdc : usdc,
            v4State.sqrtPriceX96,
            v4State.liquidity,
            v4State.tick,
            625,
          ]),
        ]);
      }
      case 'v4ModifyLiquidity': {
        const tickLower = v4State.tick - 1000 * TICK_SPACING;
        return mine('V4 ModifyLiquidity', [
          v4Log('ModifyLiquidity', [
            v4PoolId,
            someone,
            tickLower - 100 * TICK_SPACING,
            tickLower,
            10n ** 15n,
            ZERO_HASH,
          ]),
        ]);
      }
    }
  };

  const server = new WebSocketServer({ host: '127.0.0.1', port });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
  });
  server.on('connection', (ws) => {
    log('chain client connected');
    ws.on('message', (raw: Buffer) => {
      const message = JSON.parse(raw.toString()) as RpcRequest | RpcRequest[];
      ws.send(
        JSON.stringify(
          Array.isArray(message)
            ? message.map((m) => rpc(ws, m))
            : rpc(ws, message),
        ),
      );
    });
    ws.on('close', () => {
      for (const [subscription, entry] of subscriptions) {
        if (entry.ws === ws) subscriptions.delete(subscription);
      }
      log('chain client disconnected');
    });
  });

  let turn = 0;
  const timer =
    eventMs > 0
      ? setInterval(
          () => emit(MOCK_CHAIN_ROUND[turn++ % MOCK_CHAIN_ROUND.length]),
          eventMs,
        )
      : undefined;

  const { port: bound } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${bound}`,
    emit,
    blockNumber: () => block,
    close: () => {
      clearInterval(timer);
      server.clients.forEach((ws) => ws.terminate());
      return new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

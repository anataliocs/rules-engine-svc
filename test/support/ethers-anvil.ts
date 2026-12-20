import {
  AnvilContainer,
  AnvilOptions,
} from '@hellaweb3/foundryanvil-testcontainers-nodejs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { StartedNetwork } from 'testcontainers';

import {
  UNISWAP_V4_ETH_USDC_POOL_KEY,
  USDC_WETH,
} from '../../src/ethers/ethers.service';
import { poolIdOf, PoolKey } from '../../src/ethers/uniswap-v4-math';

/**
 * Anvil (a local Ethereum node) stands in for the WebSocket RPC node:
 *
 *   app ──ws──▶ anvil ── MockUniswapV2Pair (test/contracts)
 *
 * WireMock can't serve WebSocket subscriptions, so the app talks to a real
 * node and the test drives a real contract. Every `setReserves` transaction is
 * mined at once and emits a real `Sync` log to the app's `eth_subscribe`.
 * `useEthersAnvil()` points the app at it via env vars.
 */

/** Pinned for reproducible tests. */
export const ANVIL_IMAGE = 'ghcr.io/foundry-rs/foundry:v1.6.0-rc1';

const ARTIFACTS_DIR = join(__dirname, '..', 'artifacts');
const MOCK_PAIR = 'MockUniswapV2Pair.json';

/** Recorded mainnet USDC/WETH reserves (block 26531503) → 1667.135151 USDC per WETH. */
export const RECORDED_RESERVES = {
  reserve0: 8305330471917n,
  reserve1: 4981797943927775195160n,
} as const;
export const RECORDED_PRICE = '1667.135151';

/** Network alias of anvil on a shared Docker network (see `ethers-chaos.e2e-spec.ts`). */
export const ANVIL_ALIAS = 'anvil';
/** Anvil serves HTTP JSON-RPC and WebSocket on the same port. */
export const ANVIL_PORT = 8545;

/**
 * Starts anvil with the mock contracts' artifact dir; the test client signs
 * as account 0. Pass a `network` to also reach it as `ANVIL_ALIAS` from other
 * containers (the fault-injecting proxies).
 */
export function startEthersAnvil(network?: StartedNetwork) {
  const container = new AnvilContainer(
    new AnvilOptions().logs.quiet(),
    ANVIL_IMAGE,
  )
    .withArtifactsDir(ARTIFACTS_DIR)
    .withTestClient((client) => client.withAccount(0));
  if (network) container.withNetwork(network).withNetworkAliases(ANVIL_ALIAS);
  return container.start();
}

export type EthersAnvil = Awaited<ReturnType<typeof startEthersAnvil>>;

/**
 * Deploys a `MockUniswapV2Pair` holding `tokens` (default USDC/WETH, like the
 * real pair) with the recorded reserves. Returns its address.
 */
export async function deployMockPair(
  anvil: EthersAnvil,
  tokens: readonly [string, string] = [
    USDC_WETH.token0.address,
    USDC_WETH.token1.address,
  ],
): Promise<`0x${string}`> {
  const [deployer] = await anvil.addresses();
  const receipt = await anvil.deployContract(
    anvil.contractAbi(MOCK_PAIR),
    anvil.contractBytecode(MOCK_PAIR),
    deployer,
    [...tokens, RECORDED_RESERVES.reserve0, RECORDED_RESERVES.reserve1],
  );
  if (!receipt.contractAddress)
    throw new Error('MockUniswapV2Pair not deployed');
  return receipt.contractAddress;
}

/**
 * Fixed gas limit for `setReserves` (it uses at most ~30k). Don't let viem
 * estimate it: the reserves and `blockTimestampLast` share one storage slot,
 * so the cost depends on whether the block timestamp changes. An estimate
 * taken in the same second as the last block prices a no-op write, and the
 * transaction then runs out of gas when it's mined a second later
 * (failure-state.md #2).
 */
const SET_RESERVES_GAS = 100_000n;

/**
 * Mines a `setReserves` transaction, which emits `Sync(reserve0, reserve1)`.
 * Returns the receipt.
 */
export async function setReserves(
  anvil: EthersAnvil,
  pair: `0x${string}`,
  reserve0: bigint,
  reserve1: bigint,
) {
  return anvil.confirm(sendSetReserves(anvil, pair, reserve0, reserve1));
}

/**
 * Sends a `setReserves` transaction without waiting for its receipt. Anvil
 * mines it on submission, so its `Sync` log is out when this resolves, with
 * no receipt polling: for tests racing a deliberately slow read.
 */
export function sendSetReserves(
  anvil: EthersAnvil,
  pair: `0x${string}`,
  reserve0: bigint,
  reserve1: bigint,
) {
  return anvil.testClient.writeContract({
    address: pair,
    abi: anvil.contractAbi(MOCK_PAIR),
    functionName: 'setReserves',
    args: [reserve0, reserve1],
    gas: SET_RESERVES_GAS,
  });
}

/** `n` USDC / `m` WETH in raw units. */
export const usdc = (n: number) => BigInt(Math.round(n * 1e6));
export const weth = (n: number) => BigInt(n) * 10n ** 18n;

const MOCK_V3_POOL = 'MockUniswapV3Pool.json';

/**
 * Recorded mainnet USDC/WETH 0.05% V3 pool (block 26532117): its price state
 * and the initialized ticks near the price, from the same fixture as the unit
 * tests. QuoterV2 at that block gives `RECORDED_V3_BUY_10_USDC_OUT` WETH for
 * 10 USDC.
 */
const V3_FIXTURE = JSON.parse(
  readFileSync(
    join(
      __dirname,
      '..',
      '..',
      'src',
      'ethers',
      '__fixtures__',
      'uniswap-v3-usdc-weth-pool.json',
    ),
    'utf8',
  ),
) as {
  state: { sqrtPriceX96: string; tick: number; liquidity: string };
  liquidityNet: Record<string, string>;
};
export const RECORDED_V3 = {
  sqrtPriceX96: BigInt(V3_FIXTURE.state.sqrtPriceX96),
  tick: V3_FIXTURE.state.tick,
  liquidity: BigInt(V3_FIXTURE.state.liquidity),
  fee: 500,
  tickSpacing: 10,
} as const;
export const RECORDED_V3_BUY_10_USDC_OUT = '0.006032366900282378';

/** `setTicks` writes ~2 storage slots per tick; `swap` and `mint` a few. */
const V3_SETUP_GAS = 3_000_000n;
const V3_TX_GAS = 300_000n;

/**
 * Deploys a `MockUniswapV3Pool` holding `tokens` (default USDC/WETH, like the
 * real pool) at the recorded state, with the recorded initialized ticks.
 * Returns its address.
 */
export async function deployMockV3Pool(
  anvil: EthersAnvil,
  tokens: readonly [string, string] = [
    USDC_WETH.token0.address,
    USDC_WETH.token1.address,
  ],
): Promise<`0x${string}`> {
  const [deployer] = await anvil.addresses();
  const { sqrtPriceX96, tick, liquidity, fee, tickSpacing } = RECORDED_V3;
  const receipt = await anvil.deployContract(
    anvil.contractAbi(MOCK_V3_POOL),
    anvil.contractBytecode(MOCK_V3_POOL),
    deployer,
    [...tokens, fee, tickSpacing, sqrtPriceX96, tick, liquidity],
  );
  const pool = receipt.contractAddress;
  if (!pool) throw new Error('MockUniswapV3Pool not deployed');
  const entries = Object.entries(V3_FIXTURE.liquidityNet);
  await writeV3(
    anvil,
    pool,
    'setTicks',
    [entries.map(([t]) => Number(t)), entries.map(([, net]) => BigInt(net))],
    V3_SETUP_GAS,
  );
  return pool;
}

function writeV3(
  anvil: EthersAnvil,
  pool: `0x${string}`,
  functionName: 'setTicks' | 'swap' | 'mint',
  args: unknown[],
  gas = V3_TX_GAS,
) {
  return anvil.confirm(
    anvil.testClient.writeContract({
      address: pool,
      abi: anvil.contractAbi(MOCK_V3_POOL),
      functionName,
      args,
      gas,
    }),
  );
}

/** Mines a V3 `swap` to the given state, which emits `Swap`. Returns the receipt. */
export function v3Swap(
  anvil: EthersAnvil,
  pool: `0x${string}`,
  state: { sqrtPriceX96: bigint; tick: number; liquidity: bigint },
) {
  return writeV3(anvil, pool, 'swap', [
    state.sqrtPriceX96,
    state.tick,
    state.liquidity,
    0n,
    0n,
  ]);
}

/** Mines a V3 `mint` of `amount` liquidity over [tickLower, tickUpper), which emits `Mint`. */
export function v3Mint(
  anvil: EthersAnvil,
  pool: `0x${string}`,
  tickLower: number,
  tickUpper: number,
  amount: bigint,
) {
  return writeV3(anvil, pool, 'mint', [tickLower, tickUpper, amount]);
}

const MOCK_V4_POOL_MANAGER = 'MockUniswapV4PoolManager.json';
const MOCK_V4_STATE_VIEW = 'MockUniswapV4StateView.json';

/**
 * Recorded mainnet ETH/USDC 0.05% V4 pool (block 26533109), from the same
 * fixture as the unit tests: its `StateView` state (protocol fee on: 125
 * pips each way) and the initialized ticks near the price. V4Quoter at that
 * block gives `RECORDED_V4_BUY_10_USDC_OUT` ETH for 10 USDC.
 */
const V4_FIXTURE = JSON.parse(
  readFileSync(
    join(
      __dirname,
      '..',
      '..',
      'src',
      'ethers',
      '__fixtures__',
      'uniswap-v4-eth-usdc-pool.json',
    ),
    'utf8',
  ),
) as {
  state: {
    sqrtPriceX96: string;
    tick: number;
    liquidity: string;
    protocolFee: number;
    lpFee: number;
  };
  liquidityNet: Record<string, string>;
};
export const RECORDED_V4 = {
  sqrtPriceX96: BigInt(V4_FIXTURE.state.sqrtPriceX96),
  tick: V4_FIXTURE.state.tick,
  liquidity: BigInt(V4_FIXTURE.state.liquidity),
  protocolFee: V4_FIXTURE.state.protocolFee,
  lpFee: V4_FIXTURE.state.lpFee,
} as const;
export const RECORDED_V4_BUY_10_USDC_OUT = '0.005892130044895591';

/** A mock V4 `PoolManager` and the `StateView` over it, plus a pool in it. */
export interface MockV4 {
  poolManager: `0x${string}`;
  stateView: `0x${string}`;
  /** The app's default pool (mainnet ETH/USDC 0.05%, no hooks), at the recorded state */
  poolId: `0x${string}`;
}

/**
 * Deploys a `MockUniswapV4PoolManager` and a `MockUniswapV4StateView` over
 * it, and initializes `key`'s pool (default: the app's default
 * `PoolKey`, so its default `PoolId`) at the recorded state and ticks.
 */
export async function deployMockV4(
  anvil: EthersAnvil,
  key: PoolKey = UNISWAP_V4_ETH_USDC_POOL_KEY,
): Promise<MockV4> {
  const [deployer] = await anvil.addresses();
  const deploy = async (artifact: string, args: unknown[]) => {
    const { contractAddress } = await anvil.deployContract(
      anvil.contractAbi(artifact),
      anvil.contractBytecode(artifact),
      deployer,
      args,
    );
    if (!contractAddress) throw new Error(`${artifact} not deployed`);
    return contractAddress;
  };
  const poolManager = await deploy(MOCK_V4_POOL_MANAGER, []);
  const stateView = await deploy(MOCK_V4_STATE_VIEW, [poolManager]);
  const v4: MockV4 = {
    poolManager,
    stateView,
    poolId: poolIdOf(key) as `0x${string}`,
  };
  await initializeV4Pool(anvil, v4, key.tickSpacing);
  return v4;
}

/** Creates pool `v4.poolId` in the mock `PoolManager` at the recorded state and ticks. */
export async function initializeV4Pool(
  anvil: EthersAnvil,
  v4: MockV4,
  tickSpacing = UNISWAP_V4_ETH_USDC_POOL_KEY.tickSpacing,
) {
  const { sqrtPriceX96, tick, liquidity, protocolFee, lpFee } = RECORDED_V4;
  await writeV4(anvil, v4, 'initialize', [
    tickSpacing,
    sqrtPriceX96,
    tick,
    liquidity,
    protocolFee,
    lpFee,
  ]);
  const entries = Object.entries(V4_FIXTURE.liquidityNet);
  await writeV4(
    anvil,
    v4,
    'setTicks',
    [entries.map(([t]) => Number(t)), entries.map(([, net]) => BigInt(net))],
    V4_SETUP_GAS,
  );
}

/** `setTicks` writes ~2 storage slots per tick (~290 ticks recorded). */
const V4_SETUP_GAS = 25_000_000n;

/** Mines a call to the mock `PoolManager` for pool `v4.poolId` (or `poolId`). */
function writeV4(
  anvil: EthersAnvil,
  v4: MockV4,
  functionName:
    'initialize' | 'setTicks' | 'swap' | 'modifyLiquidity' | 'setProtocolFee',
  args: unknown[],
  gas = V3_TX_GAS,
  poolId: `0x${string}` = v4.poolId,
) {
  return anvil.confirm(
    anvil.testClient.writeContract({
      address: v4.poolManager,
      abi: anvil.contractAbi(MOCK_V4_POOL_MANAGER),
      functionName,
      args: [poolId, ...args],
      gas,
    }),
  );
}

/**
 * Mines a V4 `swap` on pool `poolId` (default: the app's) to the given
 * state, which emits the `PoolManager`'s `Swap` with that `PoolId` topic.
 */
export function v4Swap(
  anvil: EthersAnvil,
  v4: MockV4,
  state: { sqrtPriceX96: bigint; tick: number; liquidity: bigint },
  poolId: `0x${string}` = v4.poolId,
) {
  return writeV4(
    anvil,
    v4,
    'swap',
    [state.sqrtPriceX96, state.tick, state.liquidity, 625],
    V3_TX_GAS,
    poolId,
  );
}

/** Mines a V4 `modifyLiquidity` of `delta` over [tickLower, tickUpper), which emits `ModifyLiquidity`. */
export function v4ModifyLiquidity(
  anvil: EthersAnvil,
  v4: MockV4,
  tickLower: number,
  tickUpper: number,
  delta: bigint,
) {
  return writeV4(anvil, v4, 'modifyLiquidity', [tickLower, tickUpper, delta]);
}

/** Mines a V4 `setProtocolFee`, which emits `ProtocolFeeUpdated`. */
export function v4SetProtocolFee(
  anvil: EthersAnvil,
  v4: MockV4,
  protocolFee: number,
) {
  return writeV4(anvil, v4, 'setProtocolFee', [protocolFee]);
}

/** Every mock contract the app reads, as deployed by `deployMockContracts`. */
export interface MockContracts {
  pair: `0x${string}`;
  v3Pool: `0x${string}`;
  v4: MockV4;
}

/** Deploys the V2 pair, V3 pool and V4 PoolManager + StateView mocks at the recorded states. */
export async function deployMockContracts(
  anvil: EthersAnvil,
): Promise<MockContracts> {
  return {
    pair: await deployMockPair(anvil),
    v3Pool: await deployMockV3Pool(anvil),
    v4: await deployMockV4(anvil),
  };
}

/**
 * Point the app's ethers SDK at `wsUrl` (anvil, or a proxy in front of it)
 * and the mock contracts. Call it before booting `AppModule`, because the
 * SDK connects and the service reads the contracts in `onModuleInit`.
 * Returns a function that restores the env.
 */
export function useEthersAnvil(
  wsUrl: string,
  contracts: Pick<MockContracts, 'pair' | 'v3Pool'> & {
    v4: Pick<MockV4, 'poolManager' | 'stateView'>;
  },
  httpUrl?: string,
): () => void {
  const env: Record<string, string | undefined> = {
    ETHERS_WS_RPC_URL: wsUrl,
    ETHERS_PAIR_ADDRESS: contracts.pair,
    ETHERS_V3_POOL_ADDRESS: contracts.v3Pool,
    ETHERS_V4_POOL_MANAGER_ADDRESS: contracts.v4.poolManager,
    ETHERS_V4_STATE_VIEW_ADDRESS: contracts.v4.stateView,
    ETHERS_HTTP_RPC_URL: httpUrl,
  };
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) process.env[name] = value;
  }
  return () => {
    for (const name of Object.keys(env)) delete process.env[name];
  };
}

/**
 * For specs that boot `AppModule` without testing the ethers feeds: starts
 * anvil, deploys the mock contracts and points the app at them, so the
 * ethers SDK stays off the network. Call `stop()` in `afterAll`.
 */
export async function startEthersUpstream(): Promise<{
  stop: () => Promise<void>;
}> {
  const anvil = await startEthersAnvil();
  const restoreEnv = useEthersAnvil(
    anvil.wsUrl,
    await deployMockContracts(anvil),
  );
  return {
    stop: async () => {
      restoreEnv();
      await anvil.stop();
    },
  };
}

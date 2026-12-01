import {
  AnvilContainer,
  AnvilOptions,
} from '@hellaweb3/foundryanvil-testcontainers-nodejs';
import { readFileSync } from 'node:fs';
import { StartedNetwork } from 'testcontainers';
import { join } from 'node:path';
import { USDC_WETH } from '../../src/ethers/ethers.service';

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

/**
 * Point the app's ethers SDK at `wsUrl` (anvil, or a proxy in front of it),
 * `pair` and `v3Pool`. Call it before booting `AppModule`, because the SDK
 * connects and the service reads the contracts' tokens in `onModuleInit`.
 * Returns a function that restores the env.
 */
export function useEthersAnvil(
  wsUrl: string,
  pair: string,
  v3Pool: string,
  httpUrl?: string,
): () => void {
  process.env.ETHERS_WS_RPC_URL = wsUrl;
  process.env.ETHERS_PAIR_ADDRESS = pair;
  process.env.ETHERS_V3_POOL_ADDRESS = v3Pool;
  if (httpUrl) process.env.ETHERS_HTTP_RPC_URL = httpUrl;
  return () => {
    delete process.env.ETHERS_WS_RPC_URL;
    delete process.env.ETHERS_PAIR_ADDRESS;
    delete process.env.ETHERS_V3_POOL_ADDRESS;
    delete process.env.ETHERS_HTTP_RPC_URL;
  };
}

/**
 * For specs that boot `AppModule` without testing the ethers feeds: starts
 * anvil, deploys the mock pair and pool and points the app at them, so the
 * ethers SDK stays off the network. Call `stop()` in `afterAll`.
 */
export async function startEthersUpstream(): Promise<{
  stop: () => Promise<void>;
}> {
  const anvil = await startEthersAnvil();
  const restoreEnv = useEthersAnvil(
    anvil.wsUrl,
    await deployMockPair(anvil),
    await deployMockV3Pool(anvil),
  );
  return {
    stop: async () => {
      restoreEnv();
      await anvil.stop();
    },
  };
}

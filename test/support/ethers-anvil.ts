import {
  AnvilContainer,
  AnvilOptions,
} from '@hellaweb3/foundryanvil-testcontainers-nodejs';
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

/** Starts anvil with the mock pair's artifact dir; the test client signs as account 0. */
export function startEthersAnvil() {
  return new AnvilContainer(new AnvilOptions().logs.quiet(), ANVIL_IMAGE)
    .withArtifactsDir(ARTIFACTS_DIR)
    .withTestClient((client) => client.withAccount(0))
    .start();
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
  return anvil.confirm(
    anvil.testClient.writeContract({
      address: pair,
      abi: anvil.contractAbi(MOCK_PAIR),
      functionName: 'setReserves',
      args: [reserve0, reserve1],
      gas: SET_RESERVES_GAS,
    }),
  );
}

/** `n` USDC / `m` WETH in raw units. */
export const usdc = (n: number) => BigInt(Math.round(n * 1e6));
export const weth = (n: number) => BigInt(n) * 10n ** 18n;

/**
 * Point the app's ethers SDK at `wsUrl` (anvil, or a proxy in front of it)
 * and `pair`. Call it before booting `AppModule`, because the SDK connects and
 * the service reads the pair's tokens in `onModuleInit`. Returns a function
 * that restores the env.
 */
export function useEthersAnvil(wsUrl: string, pair: string): () => void {
  process.env.ETHERS_WS_RPC_URL = wsUrl;
  process.env.ETHERS_PAIR_ADDRESS = pair;
  return () => {
    delete process.env.ETHERS_WS_RPC_URL;
    delete process.env.ETHERS_PAIR_ADDRESS;
  };
}

/**
 * For specs that boot `AppModule` without testing the ethers feed: starts
 * anvil, deploys the mock pair and points the app at it, so the ethers SDK
 * stays off the network. Call `stop()` in `afterAll`.
 */
export async function startEthersUpstream(): Promise<{
  stop: () => Promise<void>;
}> {
  const anvil = await startEthersAnvil();
  const restoreEnv = useEthersAnvil(anvil.wsUrl, await deployMockPair(anvil));
  return {
    stop: async () => {
      restoreEnv();
      await anvil.stop();
    },
  };
}

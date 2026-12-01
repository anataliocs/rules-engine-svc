import type { PoolKey } from '../ethers/uniswap-v4-math';

export interface EthersSdkConfig {
  /*
   * WebSocket JSON-RPC URL of an Ethereum node. Subscriptions (`eth_subscribe`)
   * need a WebSocket, not HTTP. May embed a provider API key, so it is never logged.
   * Example: `wss://ethereum-rpc.publicnode.com`, or anvil's `ws://` URL in e2e tests.
   * https://docs.ethers.org/v6/api/providers/#WebSocketProvider
   */
  wsRpcUrl: string;
  /*
   * Address of the Uniswap V2 pair contract to read and watch.
   * Example: `0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc` (USDC/WETH), or the
   * mock pair deployed to anvil in e2e tests.
   */
  pairAddress: string;
  /*
   * Address of the Uniswap V3 pool contract to read and watch.
   * Example: `0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640` (USDC/WETH 0.05%),
   * or the mock pool deployed to anvil in e2e tests.
   */
  v3PoolAddress: string;
  /*
   * Uniswap V4 singleton `PoolManager`: every V4 pool lives in it, and it
   * emits their `Swap` / `ModifyLiquidity` logs, indexed by `PoolId`.
   * Example: `0x000000000004444c5dc75cB358380D2e3dE08A90` (mainnet), or the
   * mock deployed to anvil in e2e tests.
   * https://docs.uniswap.org/contracts/v4/deployments
   */
  v4PoolManagerAddress: string;
  /*
   * Uniswap V4 `StateView` lens over that `PoolManager` (`getSlot0`,
   * `getLiquidity`, tick reads by `PoolId`).
   * Example: `0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227` (mainnet).
   */
  v4StateViewAddress: string;
  /*
   * The V4 pool to read and watch: its `PoolKey`, and `PoolId` =
   * `keccak256(abi.encode(poolKey))` (computed by the feature module).
   */
  v4Pool: { key: PoolKey; id: string };
  /*
   * Optional HTTP JSON-RPC URL of a node on the same chain. When set, reads
   * (`eth_call`, `eth_blockNumber`, `eth_gasPrice`) use it, with a timeout and
   * one request per call; subscriptions stay on `wsRpcUrl`. May embed a
   * provider API key, so only its host is logged. The fault-injection e2e
   * tests point it at WireMock proxying to anvil.
   */
  httpRpcUrl?: string;
}

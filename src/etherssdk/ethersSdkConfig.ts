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
}

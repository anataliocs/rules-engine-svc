export interface CoinbaseExchangeSdkConfig {
  /*
   * Product fetched once at startup to check connectivity (and that the
   * product exists). Example: `ETH-USD`
   * https://docs.cdp.coinbase.com/exchange/reference/exchangerestapi_getproduct
   */
  healthCheckProductId: string;
  /*
   * Override the API protocol + domain. Defaults to https://api.exchange.coinbase.com.
   * Example: the WireMock container URL in e2e tests.
   */
  baseUrl?: string;
}

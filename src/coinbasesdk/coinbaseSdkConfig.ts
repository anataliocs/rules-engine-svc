export interface CoinbaseSdkConfig {
  /*
   * Coinbase Advanced Trade API key name (CDP API key). Optional: public
   * market-data endpoints (e.g. product price) do not require auth.
   * https://docs.cdp.coinbase.com/coinbase-app/authentication-authorization/api-key-authentication
   */
  apiKey?: string;
  /*
   * Coinbase Advanced Trade API private key (PEM). Optional, see `apiKey`.
   */
  apiSecret?: string;
  /*
   * Override the API protocol + domain. Defaults to https://api.coinbase.com.
   * Example: the WireMock container URL in e2e tests.
   */
  baseUrl?: string;
}

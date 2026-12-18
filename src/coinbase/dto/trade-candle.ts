/**
 * One ETH-USDC candle from the Advanced Trade API. Prices and volume stay
 * decimal strings, as Coinbase sends them, so they convert exactly.
 */
export class TradeCandle {
  /** Coinbase product id: `ETH-USDC` */
  productId: string;
  /** Candle width in seconds: `60` */
  granularity: number;
  /** ISO-8601 start of the candle's time bucket */
  start: string;
  /** Last trade price in the bucket so far, in USDC */
  close: string;
  /** ETH traded in the bucket so far */
  volume: string;
}

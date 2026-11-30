/** One OHLCV candle from the Coinbase Exchange API. */
export class Candle {
  /** Coinbase product id, e.g. `ETH-USD` */
  productId: string;
  /** Candle width in seconds, e.g. `60` */
  granularity: number;
  /** ISO-8601 start of the candle's time bucket */
  start: string;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Volume traded in the base currency during the bucket */
  volume: number;
}

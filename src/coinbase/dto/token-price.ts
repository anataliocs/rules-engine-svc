export class TokenPrice {
  /** Coinbase product id, e.g. `ETH-USDC` */
  productId: string;
  baseCurrency: string;
  quoteCurrency: string;
  /** Last trade price, quoted in `quoteCurrency` (string to preserve precision) */
  price: string;
  priceChangePercent24h: string;
  /** ISO-8601 time the price was fetched */
  timestamp: string;
}

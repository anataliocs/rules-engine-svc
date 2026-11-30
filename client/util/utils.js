export function createLinkCoinbase(tokenPrice) {
  const link = document.createElement('a');
  link.href = `https://www.coinbase.com/advanced-trade/spot/${tokenPrice.productId}`;
  link.text = `${tokenPrice.productId} @ ${tokenPrice.price} ${tokenPrice.quoteCurrency} - View on Coinbase`;
  link.target = '_blank';
  link.title = 'Open Market in Coinbase Advanced Trade';
  return link;
}

export function createLinkCoinbaseCandle(candle) {
  const link = document.createElement('a');
  link.href = `https://www.coinbase.com/advanced-trade/spot/${candle.productId}`;
  link.text = `${candle.productId} ${candle.granularity / 60}m candle @ ${candle.start} - View on Coinbase`;
  link.target = '_blank';
  link.title = 'Open Market in Coinbase Advanced Trade';
  return link;
}

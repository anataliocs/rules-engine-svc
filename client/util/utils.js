export function createLinkCoinbase({ detail: tokenPrice }) {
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

export function createLinkEthersSpotPrice({ detail: spotPrice }) {
  const link = document.createElement('a');
  link.href = spotPrice.transactionHash
    ? `https://etherscan.io/tx/${spotPrice.transactionHash}`
    : `https://etherscan.io/block/${spotPrice.blockNumber}`;
  link.text = `${spotPrice.baseToken}/${spotPrice.quoteToken} @ ${spotPrice.price} (${spotPrice.source}, block ${spotPrice.blockNumber}) - View on Etherscan`;
  link.target = '_blank';
  link.title = spotPrice.transactionHash
    ? 'Open the Sync transaction on Etherscan'
    : 'Open the snapshot block on Etherscan';
  return link;
}

export function createLinkEthersV3SpotPrice({ detail: v3 }) {
  const link = document.createElement('a');
  link.href = v3.transactionHash
    ? `https://etherscan.io/tx/${v3.transactionHash}`
    : `https://etherscan.io/block/${v3.blockNumber}`;
  link.text = `V3 ${v3.baseToken}/${v3.quoteToken} @ ${v3.price} (tick ${v3.tick}, ${v3.source}, block ${v3.blockNumber}) - View on Etherscan`;
  link.target = '_blank';
  link.title = v3.transactionHash
    ? `Open the ${v3.source} transaction on Etherscan`
    : 'Open the slot0 block on Etherscan';
  return link;
}

export function createLinkEthersV4SpotPrice({ detail: v4 }) {
  const link = document.createElement('a');
  link.href = v4.transactionHash
    ? `https://etherscan.io/tx/${v4.transactionHash}`
    : `https://etherscan.io/block/${v4.blockNumber}`;
  link.text = `V4 ${v4.baseToken}/${v4.quoteToken} @ ${v4.price} (tick ${v4.tick}, ${v4.source}, block ${v4.blockNumber}) - View on Etherscan`;
  link.target = '_blank';
  link.title = v4.transactionHash
    ? `Open the ${v4.source} transaction on Etherscan`
    : 'Open the StateView block on Etherscan';
  return link;
}

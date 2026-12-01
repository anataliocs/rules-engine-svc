import { SSEConnect } from '../../common/sseConnect.js';
import { createLinkEthersSpotPrice } from '../../../../util/utils.js';

const eventSource = new SSEConnect(
  'http://127.0.0.1:3000/ethers/sse/eth-usdc-price/',
  createLinkEthersSpotPrice
);

// USDC has 6 decimals, WETH 18 (token0 / token1 of the pair).
const formatUnits = (raw, decimals) =>
  (Number(BigInt(raw) / 10n ** BigInt(decimals - 2)) / 100).toLocaleString();

// Latest spot price headline, alongside the shared SSEConnect message log.
let lastPrice;
eventSource.eventSource.addEventListener('message', (msg) => {
  const data = JSON.parse(msg.data);
  const price = Number(data.price);
  const priceEl = document.querySelector('#price');
  priceEl.textContent = `${price.toFixed(2)} ${data.quoteToken}`;
  priceEl.dataset.direction =
    lastPrice === undefined || price === lastPrice ? '' : price > lastPrice ? 'up' : 'down';
  lastPrice = price;

  document.querySelector('#source').textContent =
    data.source === 'Sync' ? 'Sync event' : 'getReserves snapshot';
  document.querySelector('#block').textContent = data.blockNumber;
  document.querySelector('#updated').textContent =
    new Date(data.timestamp).toLocaleTimeString();
  document.querySelector('#pair').textContent = data.pair;
  document.querySelector('#reserves').textContent =
    `${formatUnits(data.reserve0, 6)} USDC · ${formatUnits(data.reserve1, 18)} WETH`;
});

// Close SSE connection
document
  .querySelector('#close-connection-button')
  .addEventListener('click', () => {
    console.log('Closing SSE connection...');
    eventSource.closeEventSource();
  });

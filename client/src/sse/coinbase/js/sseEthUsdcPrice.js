import { SSEConnect } from '../../common/sseConnect.js';
import { createLinkCoinbase } from '../../../../util/utils.js';

const eventSource = new SSEConnect(
  'http://127.0.0.1:3000/coinbase/sse/eth-usdc-price/',
  createLinkCoinbase
);

// Latest price headline, alongside the shared SSEConnect message log.
let lastPrice;
eventSource.eventSource.addEventListener('message', (msg) => {
  const { detail: data } = JSON.parse(msg.data); // PriceUpdate → TokenPrice
  const price = Number(data.price);
  const priceEl = document.querySelector('#price');
  priceEl.textContent = `${price.toFixed(2)} ${data.quoteCurrency}`;
  priceEl.dataset.direction =
    lastPrice === undefined || price === lastPrice ? '' : price > lastPrice ? 'up' : 'down';
  lastPrice = price;

  const change = Number(data.priceChangePercent24h);
  document.querySelector('#change').textContent =
    `${change >= 0 ? '+' : ''}${change.toFixed(2)}% (24h)`;
  document.querySelector('#updated').textContent =
    new Date(data.timestamp).toLocaleTimeString();
});

// Close SSE connection
document
  .querySelector('#close-connection-button')
  .addEventListener('click', () => {
    console.log('Closing SSE connection...');
    eventSource.closeEventSource();
  });

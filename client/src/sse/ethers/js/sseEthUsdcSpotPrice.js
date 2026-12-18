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
  const { detail: data } = JSON.parse(msg.data); // PriceUpdate → pool DTO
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

// Execution quote ladder: one row per ticket size, buy and sell side by side.
const fmtPrice = (p) =>
  Number(p).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const cell = (text, className = '') => {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
};
eventSource.eventSource.addEventListener('message', (msg) => {
  const { lpFeeBps, gas, quotes } = JSON.parse(msg.data).detail;
  if (!quotes) return;
  document.querySelector('#lp-fee').textContent = `${lpFeeBps / 100}%`;
  document.querySelector('#gas-price').textContent = (Number(gas.gasPriceWei) / 1e9).toFixed(3);
  document.querySelector('#gas-units').textContent = gas.gasUnits.toLocaleString();
  document.querySelector('#gas-cost').textContent = Number(gas.cost).toFixed(4);

  const rows = quotes
    .filter((q) => q.side === 'buy')
    .map((buy) => {
      const sell = quotes.find((q) => q.side === 'sell' && q.notional === buy.notional);
      const tr = document.createElement('tr');
      tr.append(
        cell(`$${Number(buy.notional).toLocaleString()}`),
        cell(fmtPrice(buy.executionPrice), 'buy'),
        cell(buy.slippageBps),
        cell(fmtPrice(buy.allInPrice)),
        cell(fmtPrice(sell.executionPrice), 'sell'),
        cell(sell.slippageBps),
        cell(fmtPrice(sell.allInPrice)),
      );
      tr.title =
        `Buy: ${buy.amountIn} USDC → ${buy.amountOut} WETH (fee ${buy.lpFee} USDC)\n` +
        `Sell: ${sell.amountIn} WETH → ${sell.amountOut} USDC (fee ≈ ${sell.lpFee} USDC)`;
      return tr;
    });
  document.querySelector('#quotes tbody').replaceChildren(...rows);
});

// Close SSE connection
document
  .querySelector('#close-connection-button')
  .addEventListener('click', () => {
    console.log('Closing SSE connection...');
    eventSource.closeEventSource();
  });

import { SSEConnect } from '../../common/sseConnect.js';
import { createLinkEthersV4SpotPrice } from '../../../../util/utils.js';

const eventSource = new SSEConnect(
  'http://127.0.0.1:3000/ethers/sse/uniswap-v4/eth-usdc-price/',
  createLinkEthersV4SpotPrice
);

const $ = (selector) => document.querySelector(selector);
const usd = (value, digits = 2) =>
  Number(value).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
const signed = (value, digits = 2) => `${Number(value) > 0 ? '+' : ''}${usd(value, digits)}`;
const SOURCES = {
  StateView: 'StateView read',
  Swap: 'PoolManager Swap event',
  ModifyLiquidity: 'StateView re-read after ModifyLiquidity',
  ProtocolFeeUpdated: 'StateView re-read after ProtocolFeeUpdated',
};
const pct = (pips) => `${(pips / 10_000).toLocaleString(undefined, { maximumFractionDigits: 4 })}%`;
const short = (address) => (/^0x0{40}$/i.test(address) ? 'none' : `${address.slice(0, 6)}…${address.slice(-4)}`);

// Spot price headline and pool state, alongside the shared SSEConnect message log.
let lastPrice;
eventSource.eventSource.addEventListener('message', (msg) => {
  const { detail: data } = JSON.parse(msg.data); // PriceUpdate → pool DTO
  const price = Number(data.price);
  const priceEl = $('#price');
  priceEl.textContent = `${usd(data.price, 6)} ${data.quoteToken}`;
  priceEl.dataset.direction =
    lastPrice === undefined || price === lastPrice ? '' : price > lastPrice ? 'up' : 'down';
  lastPrice = price;

  $('#source').textContent = SOURCES[data.source] ?? data.source;
  $('#block').textContent = data.blockNumber;
  $('#updated').textContent = new Date(data.timestamp).toLocaleTimeString();
  $('#pool-id').textContent = data.poolId;
  $('#pool-manager').textContent = data.poolManager;
  $('#state-view').textContent = data.stateView;
  const key = data.poolKey;
  $('#pool-key').textContent =
    `ETH (${short(key.currency0)}) / USDC (${short(key.currency1)}) · fee ${key.fee} · spacing ${key.tickSpacing} · hooks ${short(key.hooks)}`;
  $('#lp-fee-pips').textContent = pct(data.lpFeePips);
  $('#protocol-fee').textContent = `${pct(data.protocolFeePips.buy)} / ${pct(data.protocolFeePips.sell)}`;
  $('#swap-fee').textContent = `${pct(data.swapFeePips.buy)} / ${pct(data.swapFeePips.sell)}`;
  $('#sqrt-price').textContent = data.sqrtPriceX96;
  $('#tick').textContent = data.tick;
  $('#liquidity').textContent = BigInt(data.liquidity).toLocaleString();

  showRange('liq', data.liquidityRange, data.price);
  showRange('bucket', data.tickRange, data.price);
});

/** Places the mid price on a range bar: low → high price, marker at the mid. */
function showRange(prefix, range, price) {
  const ticks = $(`#${prefix}-ticks`);
  if (!range) {
    ticks.textContent = 'none initialized within one bitmap word';
    return;
  }
  ticks.textContent = `ticks ${range.tickLower} → ${range.tickUpper}`;
  const low = Number(range.priceLow);
  const high = Number(range.priceHigh);
  const position = Math.min(Math.max((Number(price) - low) / (high - low), 0), 1);
  $(`#${prefix}-marker`).style.left = `${(position * 100).toFixed(2)}%`;
  $(`#${prefix}-low`).textContent = usd(range.priceLow, 4);
  $(`#${prefix}-mid`).textContent = `${usd(price, 6)} (${(position * 100).toFixed(1)}%)`;
  $(`#${prefix}-high`).textContent = usd(range.priceHigh, 4);
}

// Execution quote table: per ticket size, a buy row and a sell row.
const cell = (text, className = '') => {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
};
eventSource.eventSource.addEventListener('message', (msg) => {
  const { lpFeeBps, gas, quotes } = JSON.parse(msg.data).detail;
  if (!quotes) return;
  $('#lp-fee').textContent = `${lpFeeBps / 100}%`;
  $('#gas-price').textContent = (Number(gas.gasPriceWei) / 1e9).toFixed(3);
  $('#gas-units').textContent = gas.gasUnits.toLocaleString();
  $('#gas-cost').textContent = Number(gas.cost).toFixed(4);

  const rows = quotes.map((q) => {
    const buy = q.side === 'buy';
    const tr = document.createElement('tr');
    if (buy) tr.className = 'first-of-size';
    tr.append(
      cell(buy ? `$${Number(q.notional).toLocaleString()}` : ''),
      cell(buy ? 'Buy ETH' : 'Sell ETH', q.side),
      cell(
        buy
          ? `${usd(q.amountIn)} USDC → ${Number(q.amountOut).toFixed(6)} ETH`
          : `${Number(q.amountIn).toFixed(6)} ETH → ${usd(q.amountOut)} USDC`
      ),
      cell(usd(q.executionPrice), q.side),
      cell(signed(q.spotDelta)),
      cell(`$${usd(q.lpFee, 4)}`),
      cell(`$${usd(q.protocolFee ?? 0, 4)}`),
      cell(q.priceImpactBps),
      cell(q.slippageBps),
      cell(usd(q.allInPrice)),
      cell(q.allInSlippageBps),
      cell(`${buy ? 'Cost' : 'Net'} $${usd(q.allInAmount)}`)
    );
    tr.title = `${q.ticksCrossed ?? 0} initialized tick(s) crossed`;
    return tr;
  });
  $('#quotes tbody').replaceChildren(...rows);
});

// Close SSE connection
$('#close-connection-button').addEventListener('click', () => {
  console.log('Closing SSE connection...');
  eventSource.closeEventSource();
});

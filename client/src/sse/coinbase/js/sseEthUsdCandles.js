import { SSEConnect } from '../../common/sseConnect.js';
import { createLinkCoinbaseCandle } from '../../../../util/utils.js';

const eventSource = new SSEConnect(
  'http://127.0.0.1:3000/coinbase/sse/eth-usd-candles/',
  createLinkCoinbaseCandle
);

const MAX_ROWS = 10;
const fmt = (n, digits = 2) => Number(n).toFixed(digits);
const time = (iso) =>
  new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// Current candle and recent-candles table, alongside the shared SSEConnect message log.
// The forming candle is re-sent as it updates, so rows are keyed by `start` and replaced in place.
// Right after a bucket rolls over, Coinbase can briefly report the previous bucket as newest
// again, carrying its final values. The table takes that update. The headline ignores it so it
// doesn't jump back a bucket. (ISO strings compare chronologically.)
let newestStart = '';

eventSource.eventSource.addEventListener('message', (msg) => {
  const candle = JSON.parse(msg.data);
  const direction =
    candle.close > candle.open ? 'up' : candle.close < candle.open ? 'down' : '';

  upsertRow(candle, direction);
  if (candle.start < newestStart) return;
  newestStart = candle.start;

  const closeEl = document.querySelector('#close');
  closeEl.textContent = `${fmt(candle.close)} USD`;
  closeEl.dataset.direction = direction;
  document.querySelector('#candle-start').textContent =
    `${candle.granularity / 60}m candle from ${time(candle.start)}`;
  for (const field of ['open', 'high', 'low']) {
    document.querySelector(`#${field}`).textContent = fmt(candle[field]);
  }
  document.querySelector('#volume').textContent = `${fmt(candle.volume, 4)} ETH`;
});

function upsertRow(candle, direction) {
  const rows = document.querySelector('#candles');
  const row = document.createElement('tr');
  row.dataset.start = candle.start;
  row.dataset.direction = direction;
  for (const value of [
    time(candle.start),
    fmt(candle.open),
    fmt(candle.high),
    fmt(candle.low),
    fmt(candle.close),
    fmt(candle.volume, 4),
  ]) {
    const cell = document.createElement('td');
    cell.textContent = value;
    row.appendChild(cell);
  }
  const existing = rows.querySelector(`tr[data-start="${candle.start}"]`);
  if (existing) existing.replaceWith(row);
  else {
    // Keep rows newest-first even when an older bucket arrives late.
    const older = [...rows.children].find((r) => r.dataset.start < candle.start);
    if (older) older.before(row);
    else rows.append(row);
  }
  while (rows.children.length > MAX_ROWS) rows.lastElementChild.remove();
}

// Close SSE connection
document
  .querySelector('#close-connection-button')
  .addEventListener('click', () => {
    console.log('Closing SSE connection...');
    eventSource.closeEventSource();
  });

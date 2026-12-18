#!/usr/bin/env node
// WebSocket client for the VWAP gateway (curl can't speak WebSocket).
// Needs Node.js >= 22 (built-in WebSocket), nothing else.
//
// Usage: ./scripts/vwap/ws-client.mjs [topic ...]
//   topics: vwap (default), volume/coinbase, volume/uniswap-v2,
//           volume/uniswap-v3, volume/uniswap-v4
// WS_URL overrides the address (default ws://127.0.0.1:3000/vwap/ws).

const url = process.env.WS_URL ?? 'ws://127.0.0.1:3000/vwap/ws';
const topics = process.argv.slice(2);
if (topics.length === 0) topics.push('vwap');

console.log(`\n Connecting to the VWAP WebSocket gateway at ${url}: ${topics.join(', ')} \n`);
console.log(' ------------------------- ');

const socket = new WebSocket(url);
socket.addEventListener('open', () => {
  for (const topic of topics) {
    socket.send(JSON.stringify({ event: 'subscribe', data: { topic } }));
  }
});
socket.addEventListener('message', ({ data }) => {
  console.log(`Received message: ${data}`);
});
socket.addEventListener('error', () => {
  console.error(`Could not connect to ${url}: is the app running?`);
});
socket.addEventListener('close', ({ code }) => {
  console.log(`Connection closed (${code})`);
  process.exit(code === 1000 || code === 1005 ? 0 : 1);
});

// Ctrl-C: unsubscribe and close cleanly.
process.once('SIGINT', () => {
  for (const topic of topics) {
    socket.send(JSON.stringify({ event: 'unsubscribe', data: { topic } }));
  }
  socket.close(1000);
});

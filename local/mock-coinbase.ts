import { createServer, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * Local stand-in for the two Coinbase REST APIs the app polls, on one port:
 * Advanced Trade (`/api/v3/brokerage/...`) and Exchange (`/products/...`).
 * Only the routes and fields the app reads are served. Prices and volume are
 * synthetic.
 *
 * Behind both candle routes is one trade tape: one-minute buckets whose
 * volume grows with the time that passes, as trades would (0.05 to 0.6 ETH a
 * second), at the price of the moment. A bucket's volume is its total so
 * far, as Coinbase reports it.
 */
export interface MockCoinbaseOptions {
  /** `0` picks a free port */
  port: number;
  /** The starting ETH-USDC price; it random-walks by up to ±0.60 per request */
  startPrice?: number;
  /**
   * Answer every Nth price request with BTC-USDC, to see the app skip a poll
   * that is not ETH/USDC. `0` (the default) never does.
   */
  wrongPairEvery?: number;
  log?: (message: string) => void;
}

export interface MockCoinbase {
  /** e.g. `http://127.0.0.1:8081`: both `COINBASE_API_BASE_URL` and `COINBASE_EXCHANGE_API_BASE_URL` */
  url: string;
  /** The last ETH-USDC price served */
  price(): number;
  /** Adds `eth` of volume to the current one-minute bucket, at the current price */
  trade(eth: number): void;
  close(): Promise<void>;
}

/** One bucket of the tape; volume in 10⁻⁸ ETH, as Coinbase's precision. */
interface Bucket {
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

const MINUTE = 60;
const VOLUME_UNITS = 1e8;
const round2 = (n: number) => Math.round(n * 100) / 100;
const volumeString = (units: number) => (units / VOLUME_UNITS).toFixed(8);

export async function startMockCoinbase({
  port,
  startPrice = 1667.13,
  wrongPairEvery = 0,
  log = () => undefined,
}: MockCoinbaseOptions): Promise<MockCoinbase> {
  let price = startPrice;
  let priceRequests = 0;
  const tape = new Map<number, Bucket>();
  let lastTradeAt = Date.now();

  const trade = (eth: number) => {
    const start = Math.floor(Date.now() / 1000 / MINUTE) * MINUTE;
    const bucket = tape.get(start) ?? {
      start,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: 0,
    };
    bucket.high = Math.max(bucket.high, price);
    bucket.low = Math.min(bucket.low, price);
    bucket.close = price;
    bucket.volume += Math.round(eth * VOLUME_UNITS);
    tape.set(start, bucket);
    for (const old of tape.keys()) {
      if (old < start - 60 * MINUTE) tape.delete(old);
    }
  };

  /** The trades since the last request: the price moves, volume accrues. */
  const advance = () => {
    const now = Date.now();
    const seconds = (now - lastTradeAt) / 1000;
    lastTradeAt = now;
    if (Math.random() < 0.7) {
      price = Math.max(1, round2(price + (Math.random() - 0.5) * 1.2));
    }
    trade(seconds * (0.05 + Math.random() * 0.55));
  };

  /** The tape's buckets of `granularity` seconds in `[from, to]`, newest first. */
  const candles = (granularity: number, from: number, to: number) => {
    const merged = new Map<number, Bucket>();
    for (const b of [...tape.values()].sort((x, y) => x.start - y.start)) {
      const start = Math.floor(b.start / granularity) * granularity;
      if (start + granularity <= from || start > to) continue;
      const m = merged.get(start);
      merged.set(
        start,
        m
          ? {
              ...m,
              high: Math.max(m.high, b.high),
              low: Math.min(m.low, b.low),
              close: b.close,
              volume: m.volume + b.volume,
            }
          : { ...b, start },
      );
    }
    return [...merged.values()].sort((a, b) => b.start - a.start);
  };

  const send = (res: ServerResponse, body: unknown, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server: Server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'https://x'); // base only to parse the path;
    const now = Math.floor(Date.now() / 1000);

    if (pathname === '/api/v3/brokerage/time') {
      return send(res, {
        iso: new Date(now * 1000).toISOString(),
        epochSeconds: `${now}`,
        epochMillis: `${now * 1000}`,
      });
    }

    // Advanced Trade candles: UNIX-second bounds, objects of strings.
    const tradeCandles =
      /^\/api\/v3\/brokerage\/market\/products\/([^/]+)\/candles$/.exec(
        pathname,
      );
    if (tradeCandles) {
      advance();
      const from = Number(searchParams.get('start') ?? now - 5 * MINUTE);
      const to = Number(searchParams.get('end') ?? now);
      log(`coinbase GET ${pathname}`);
      return send(res, {
        candles: candles(MINUTE, from, to).map((c) => ({
          start: String(c.start),
          low: c.low.toFixed(2),
          high: c.high.toFixed(2),
          open: c.open.toFixed(2),
          close: c.close.toFixed(2),
          volume: volumeString(c.volume),
        })),
      });
    }

    const product = /^\/api\/v3\/brokerage\/market\/products\/([^/]+)$/.exec(
      pathname,
    );
    if (product) {
      priceRequests++;
      advance();
      const wrong = wrongPairEvery > 0 && priceRequests % wrongPairEvery === 0;
      log(
        `coinbase GET ${pathname}${wrong ? ' -> BTC-USDC (wrong pair on purpose)' : ''}`,
      );
      return send(res, {
        product_id: wrong ? 'BTC-USDC' : product[1],
        base_currency_id: wrong ? 'BTC' : 'ETH',
        quote_currency_id: 'USDC',
        price: wrong ? '91234.56' : price.toFixed(2),
        price_percentage_change_24h: '0.4966',
      });
    }

    // Exchange candles: ISO bounds, `[time, low, high, open, close, volume]`.
    const exchangeCandles = /^\/products\/([^/]+)\/candles$/.exec(pathname);
    if (exchangeCandles) {
      advance();
      const granularity = Number(searchParams.get('granularity') ?? MINUTE);
      const bound = (name: string, fallback: number) => {
        const iso = searchParams.get(name);
        return iso ? Math.floor(Date.parse(iso) / 1000) : fallback;
      };
      return send(
        res,
        candles(
          granularity,
          bound('start', now - 300 * granularity),
          bound('end', now),
        ).map((c) => [
          c.start,
          c.low,
          c.high,
          c.open,
          c.close,
          Number(volumeString(c.volume)),
        ]),
      );
    }

    const exchangeProduct = /^\/products\/([^/]+)$/.exec(pathname);
    if (exchangeProduct) {
      return send(res, { id: exchangeProduct[1], status: 'online' });
    }

    send(res, { message: `mock Coinbase has no route ${pathname}` }, 404);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const { port: bound } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${bound}`,
    price: () => price,
    trade,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

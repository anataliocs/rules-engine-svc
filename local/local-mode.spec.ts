import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';

import { AppModule } from '../src/app.module';
import { setupApp } from '../src/app.setup';
import { PriceUpdate } from '../src/common/dto/price-update';
import {
  UNISWAP_V2_USDC_WETH_PAIR,
  UNISWAP_V3_USDC_WETH_POOL,
  UNISWAP_V4_POOL_MANAGER,
  UNISWAP_V4_STATE_VIEW,
} from '../src/ethers/ethers.service';
import { RollingVwapDto } from '../src/vwap/dto/rolling-vwap';
import { VolumeTick } from '../src/vwap/dto/volume-tick';
import { vwap } from '../src/vwap/volume-math';
import { MockChainEvent } from './mock-chain';
import { startMockCoinbase } from './mock-coinbase';
import {
  localAppEnv,
  MockUpstreams,
  startMockUpstreams,
} from './mock-upstreams';

jest.setTimeout(30_000);

/** Reads an SSE response one `data:` payload at a time. */
function sse(url: string) {
  const response = fetch(url, { headers: { accept: 'text/event-stream' } });
  const reader = response.then((res) => {
    if (res.status !== 200) throw new Error(`${url}: HTTP ${res.status}`);
    return res.body!.getReader();
  });
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next<T = PriceUpdate<any, any>>(): Promise<T> {
      const r = await reader;
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block
            .split('\n')
            .find((line) => line.startsWith('data: '));
          if (data) return JSON.parse(data.slice(6)) as T;
          continue;
        }
        const { value, done } = await r.read();
        if (done) throw new Error(`${url}: stream ended`);
        buffer += decoder.decode(value, { stream: true });
      }
    },
    close: async () => (await reader).cancel(),
  };
}

/** A WebSocket client that queues what the server sends, one message at a time. */
async function wsClient(url: string, origin?: string) {
  const socket = new WebSocket(url, origin ? { origin } : {});
  const queue: { event: string; data: unknown }[] = [];
  let wake: (() => void) | undefined;
  socket.on('message', (raw: Buffer) => {
    queue.push(JSON.parse(raw.toString()) as { event: string; data: unknown });
    wake?.();
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return {
    send: (event: string, data?: unknown) =>
      socket.send(JSON.stringify({ event, data })),
    /** The next message whose event is `event`, skipping the others. */
    async next<T = unknown>(
      event: string,
    ): Promise<{ event: string; data: T }> {
      for (;;) {
        const i = queue.findIndex((m) => m.event === event);
        if (i >= 0) return queue.splice(i, 1)[0] as { event: string; data: T };
        await new Promise<void>((resolve) => (wake = resolve));
      }
    },
    /** Every message received so far, by event. */
    events: () => queue.map((m) => m.event),
    close: () => socket.close(),
  };
}

/** How a WebSocket handshake to `url` ends: `open`, or the HTTP status refusing it. */
function handshake(url: string, origin?: string): Promise<string | number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, origin ? { origin } : {});
    socket.once('open', () => {
      socket.close();
      resolve('open');
    });
    socket.once('unexpected-response', (_req, res) =>
      resolve(res.statusCode ?? 'error'),
    );
    socket.once('error', () => resolve('error'));
  });
}

describe('localAppEnv', () => {
  const env = localAppEnv({
    coinbase: { url: 'http://127.0.0.1:1' },
    chain: { url: 'ws://127.0.0.1:2' },
  } as MockUpstreams);

  it('points every upstream at the stand-ins', () => {
    expect(env).toMatchObject({
      COINBASE_API_BASE_URL: 'http://127.0.0.1:1',
      COINBASE_EXCHANGE_API_BASE_URL: 'http://127.0.0.1:1',
      ETHERS_WS_RPC_URL: 'ws://127.0.0.1:2',
    });
  });

  it('turns off anything .env could point at a real network', () => {
    expect(env).toMatchObject({
      ETHERS_HTTP_RPC_URL: '',
      COINBASE_API_KEY: '',
      COINBASE_API_SECRET: '',
      COINBASE_PRODUCT_ID: 'ETH-USDC',
      ETHERS_PAIR_ADDRESS: UNISWAP_V2_USDC_WETH_PAIR,
      ETHERS_V3_POOL_ADDRESS: UNISWAP_V3_USDC_WETH_POOL,
      ETHERS_V4_POOL_MANAGER_ADDRESS: UNISWAP_V4_POOL_MANAGER,
      ETHERS_V4_STATE_VIEW_ADDRESS: UNISWAP_V4_STATE_VIEW,
      ETHERS_V4_POOL_FEE: '500',
      ETHERS_V4_POOL_TICK_SPACING: '10',
      ETHERS_V4_POOL_HOOKS: '0x0000000000000000000000000000000000000000',
    });
  });
});

describe('mock Coinbase', () => {
  it('answers every Nth price poll with another pair when asked to', async () => {
    const coinbase = await startMockCoinbase({ port: 0, wrongPairEvery: 2 });
    const poll = async () => {
      const res = await fetch(
        `${coinbase.url}/api/v3/brokerage/market/products/ETH-USDC`,
      );
      const { base_currency_id, quote_currency_id } = (await res.json()) as {
        base_currency_id: string;
        quote_currency_id: string;
      };
      return `${base_currency_id}/${quote_currency_id}`;
    };
    try {
      expect([await poll(), await poll(), await poll()]).toEqual([
        'ETH/USDC',
        'BTC/USDC',
        'ETH/USDC',
      ]);
    } finally {
      await coinbase.close();
    }
  });
});

/**
 * What `pnpm start:local` runs: the whole app (`AppModule`) with
 * `localAppEnv` in its environment, against the stand-ins, serving SSE.
 */
describe('local mode: the app against the stand-ins', () => {
  let upstreams: MockUpstreams;
  let app: INestApplication;
  let baseUrl: string;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    upstreams = await startMockUpstreams({
      coinbasePort: 0,
      rpcPort: 0,
      eventMs: 0, // events are pushed by the tests
      wrongPairEvery: 0,
    });
    // As the launcher does. These win over anything `.env` put in
    // process.env when AppModule was imported.
    Object.assign(process.env, localAppEnv(upstreams));
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    setupApp(app); // as main.ts: CORS and the WebSocket adapter
    await app.listen(0, '127.0.0.1');
    const server = app.getHttpServer() as Server;
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await app?.close();
    await upstreams?.close();
    process.env = savedEnv;
  });

  it('streams the Coinbase ETH-USDC price', async () => {
    const stream = sse(`${baseUrl}/coinbase/sse/eth-usdc-price/`);
    const update = await stream.next();
    await stream.close();

    expect(update).toMatchObject({
      source: 'coinbase',
      pair: 'ETH/USDC',
      blockNumber: null,
      detail: { productId: 'ETH-USDC' },
    });
    // The stand-in's price random-walks from 1667.13.
    expect(Math.abs(Number(update.price) - 1667.13)).toBeLessThan(100);
  });

  it('streams Coinbase candles', async () => {
    const stream = sse(`${baseUrl}/coinbase/sse/eth-usd-candles/`);
    const candle = await stream.next<{ productId: string; close: number }>();
    await stream.close();

    expect(candle.productId).toBe('ETH-USD');
    expect(candle.close).toBeGreaterThan(0);
  });

  it.each([
    [
      'uniswap-v2',
      '/ethers/sse/eth-usdc-price/',
      'v2Swap',
      'getReserves',
      'Sync',
    ],
    [
      'uniswap-v3',
      '/ethers/sse/uniswap-v3/eth-usdc-price/',
      'v3Swap',
      'slot0',
      'Swap',
    ],
    [
      'uniswap-v4',
      '/ethers/sse/uniswap-v4/eth-usdc-price/',
      'v4Swap',
      'StateView',
      'Swap',
    ],
  ] as const)(
    'streams %s: a snapshot, then each pushed on-chain event',
    async (source, path, event, snapshotSource, eventSource) => {
      const stream = sse(`${baseUrl}${path}`);
      const snapshot = await stream.next();
      upstreams.chain.emit(event);
      const pushed = await stream.next();
      await stream.close();

      for (const update of [snapshot, pushed]) {
        expect(update).toMatchObject({
          source,
          pair: 'ETH/USDC',
          baseToken: 'ETH',
          quoteToken: 'USDC',
        });
        expect(Number(update.price)).toBeGreaterThan(1000);
        expect((update.detail as { quotes: unknown[] }).quotes).toHaveLength(
          10,
        );
      }
      expect(snapshot.detail).toMatchObject({ source: snapshotSource });
      expect(pushed.detail).toMatchObject({ source: eventSource });
      expect(pushed.blockNumber).toBe(upstreams.chain.blockNumber());
    },
  );

  describe('volume (/vwap/sse)', () => {
    /**
     * Reads ticks from a volume stream while mining `event` every 200 ms: a
     * volume stream has no start-up snapshot, so the first tick is the sign
     * that the app's listeners are in place.
     */
    async function firstTick(
      stream: ReturnType<typeof sse>,
      event: MockChainEvent,
    ): Promise<VolumeTick> {
      const miner = setInterval(() => upstreams.chain.emit(event), 200);
      try {
        return await stream.next<VolumeTick>();
      } finally {
        clearInterval(miner);
      }
    }

    it.each([
      ['uniswap-v2', 'v2Swap', 'v2Mint', 'Mint'],
      ['uniswap-v3', 'v3Swap', 'v3Mint', 'Mint'],
      ['uniswap-v4', 'v4Swap', 'v4ModifyLiquidity', 'ModifyLiquidity'],
    ] as const)(
      '%s: a tick per swap, and volume 0 for liquidity',
      async (source, swap, liquidity, liquidityEvent) => {
        const stream = sse(`${baseUrl}/vwap/sse/${source}/eth-usdc-volume/`);
        const traded = await firstTick(stream, swap);
        upstreams.chain.emit(liquidity);
        let next = await stream.next<VolumeTick>();
        while (next.event === 'Swap') next = await stream.next<VolumeTick>();
        await stream.close();

        expect(traded).toMatchObject({
          source,
          pair: 'ETH/USDC',
          event: 'Swap',
          estimated: false,
        });
        // 100 to 20,000 USDC at the pool's price (≈ 1657 to 1697).
        expect(Number(traded.quoteVolume)).toBeGreaterThanOrEqual(99);
        expect(Number(traded.quoteVolume)).toBeLessThanOrEqual(20_100);
        expect(Number(traded.price)).toBeGreaterThan(1500);
        expect(Number(traded.price)).toBeLessThan(1900);
        expect(next).toMatchObject({
          source,
          event: liquidityEvent,
          baseVolume: '0.000000000000000000',
          quoteVolume: '0.000000',
          price: null,
        });
      },
    );

    it('coinbase: the growth of the ETH-USDC candles between polls', async () => {
      const stream = sse(`${baseUrl}/vwap/sse/coinbase/eth-usdc-volume/`);
      const tick = await stream.next<VolumeTick>(); // after the 5 s poll
      await stream.close();

      expect(tick).toMatchObject({
        source: 'coinbase',
        event: 'Candle',
        estimated: true,
        blockNumber: null,
      });
      expect(Number(tick.baseVolume)).toBeGreaterThan(0);
      expect(Number(tick.price)).toBeGreaterThan(1500);
      expect(Date.parse(tick.candleStart!)).not.toBeNaN();
    });

    it('the rolling VWAP: every source weighed into one composite price', async () => {
      const stream = sse(`${baseUrl}/vwap/sse/eth-usdc-vwap/`);
      const start = await stream.next<RollingVwapDto>();
      const swaps: MockChainEvent[] = ['v2Swap', 'v3Swap', 'v4Swap'];
      let turn = 0;
      const miner = setInterval(
        () => upstreams.chain.emit(swaps[turn++ % swaps.length]),
        100,
      );
      let v: RollingVwapDto;
      const onChain = ['uniswap-v2', 'uniswap-v3', 'uniswap-v4'] as const;
      try {
        do {
          v = await stream.next<RollingVwapDto>();
        } while (!onChain.every((s) => v.sources[s].trades > 0));
      } finally {
        clearInterval(miner);
      }
      await stream.close();

      expect(start).toMatchObject({ trigger: 'start', price: null, trades: 0 });
      expect(v).toMatchObject({
        pair: 'ETH/USDC',
        trigger: 'tick',
        windowSeconds: 300,
      });
      // The served price is Σ USDC / Σ ETH of the served volumes…
      expect(v.price).toBe(vwap([v]));
      // …and a weighted average lies between the sources' own VWAPs.
      const parts = onChain.map((s) => Number(v.sources[s].price));
      expect(Number(v.price)).toBeGreaterThanOrEqual(Math.min(...parts));
      expect(Number(v.price)).toBeLessThanOrEqual(Math.max(...parts));
      expect(Date.parse(v.tick!.timestamp)).toBeGreaterThan(
        Date.parse(v.windowStart),
      );
    });

    describe('over WebSocket (/vwap/ws)', () => {
      const wsUrl = () => baseUrl.replace('http', 'ws') + '/vwap/ws';

      it('streams the VWAP and a source’s volume to one connection', async () => {
        const ws = await wsClient(wsUrl());
        ws.send('subscribe', { topic: 'vwap' });
        expect((await ws.next('subscribed')).data).toEqual({ topic: 'vwap' });
        const first = await ws.next<RollingVwapDto>('vwap');
        expect(first.data).toMatchObject({
          pair: 'ETH/USDC',
          windowSeconds: 300,
        });

        ws.send('subscribe', { topic: 'volume/uniswap-v2' });
        await ws.next('subscribed');
        const miner = setInterval(() => upstreams.chain.emit('v2Swap'), 200);
        let volume: { event: string; data: VolumeTick };
        let vwapAfter: { event: string; data: RollingVwapDto };
        try {
          volume = await ws.next<VolumeTick>('volume');
          // The same trade, weighed into the VWAP.
          do {
            vwapAfter = await ws.next<RollingVwapDto>('vwap');
          } while (
            vwapAfter.data.tick?.transactionHash !== volume.data.transactionHash
          );
        } finally {
          clearInterval(miner);
        }
        expect(volume.data).toMatchObject({
          source: 'uniswap-v2',
          event: 'Swap',
        });
        expect(vwapAfter.data.sources['uniswap-v2'].trades).toBeGreaterThan(0);

        ws.send('unsubscribe', { topic: 'volume/uniswap-v2' });
        expect((await ws.next('unsubscribed')).data).toEqual({
          topic: 'volume/uniswap-v2',
        });
        ws.send('subscribe', { topic: 'volume/binance' });
        expect(
          (await ws.next<{ topics: string[] }>('error')).data.topics,
        ).toContain('vwap');
        ws.close();
      });

      it('accepts the thin clients’ origins and refuses others with 401', async () => {
        expect(await handshake(wsUrl(), 'http://127.0.0.1:5500')).toBe('open');
        expect(await handshake(wsUrl())).toBe('open'); // no Origin: not a browser
        expect(await handshake(wsUrl(), 'https://evil.example')).toBe(401);
      });

      it('refuses any other path', async () => {
        expect(await handshake(baseUrl.replace('http', 'ws') + '/nope')).toBe(
          'error',
        );
      });
    });

    it('answers an unknown source with 404', async () => {
      const res = await fetch(`${baseUrl}/vwap/sse/binance/eth-usdc-volume/`);
      expect(res.status).toBe(404);
    });
  });
});

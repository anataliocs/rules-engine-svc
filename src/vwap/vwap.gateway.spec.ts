import { Observable, ReplaySubject, Subject } from 'rxjs';
import { WebSocket } from 'ws';

import { isAllowedOrigin } from '../app.setup';
import { PRICE_SOURCES, PriceSource } from '../common/dto/price-update';
import { VolumeTick } from './dto/volume-tick';
import { RollingVwap, RollingVwapWindow } from './rolling-vwap';
import { volumeFields } from './volume-math';
import { VolumeService } from './volume.service';
import { VWAP_TOPICS, VwapGateway } from './vwap.gateway';
import { VwapService } from './vwap.service';

/** A connected client: what the gateway sent it, parsed. */
class FakeSocket {
  readyState: number = WebSocket.OPEN;
  readonly sent: { event: string; data: unknown }[] = [];
  send(raw: string) {
    this.sent.push(JSON.parse(raw) as { event: string; data: unknown });
  }
  events() {
    return this.sent.map((m) => m.event);
  }
}

const tick = (source: PriceSource, eth: number): VolumeTick => ({
  source,
  pair: 'ETH/USDC',
  event: 'Swap',
  ...volumeFields({
    base: BigInt(eth * 1e6) * 10n ** 12n,
    quote: BigInt(eth * 2000 * 1e6),
  }),
  estimated: false,
  blockNumber: 1,
  transactionHash: '0x1',
  logIndex: 0,
  candleStart: null,
  timestamp: '2026-12-01T00:00:00.000Z',
});

const rolling = (price: bigint | null): RollingVwap => ({
  pair: 'ETH/USDC',
  ...new RollingVwapWindow(60_000).volume(),
  price,
  windowMs: 60_000,
  windowStart: 0,
  windowEnd: 60_000,
  windowComplete: true,
  trigger: 'tick',
  tick: null,
});

describe('VwapGateway', () => {
  let gateway: VwapGateway;
  /** The VWAP stream: replays its latest value, as `VwapService`'s does. */
  let vwap$: ReplaySubject<RollingVwap>;
  let volume$: Record<PriceSource, Subject<VolumeTick>>;
  /** Live subscriptions to each source's volume stream. */
  let volumeSubscribers: Map<PriceSource, number>;

  /** `volume$[source]`, counting its live subscriptions. */
  const countedVolume$ = (source: PriceSource) =>
    new Observable<VolumeTick>((subscriber) => {
      volumeSubscribers.set(source, (volumeSubscribers.get(source) ?? 0) + 1);
      const inner = volume$[source].subscribe(subscriber);
      return () => {
        volumeSubscribers.set(source, volumeSubscribers.get(source)! - 1);
        inner.unsubscribe();
      };
    });

  beforeEach(() => {
    volumeSubscribers = new Map();
    vwap$ = new ReplaySubject(1);
    volume$ = Object.fromEntries(
      PRICE_SOURCES.map((s) => [s, new Subject<VolumeTick>()]),
    ) as Record<PriceSource, Subject<VolumeTick>>;
    gateway = new VwapGateway(
      { volume$: countedVolume$ } as unknown as VolumeService,
      { ethUsdcVwap$: vwap$ } as unknown as VwapService,
    );
  });

  const connect = () => {
    const socket = new FakeSocket();
    gateway.handleConnection(as(socket));
    return socket;
  };
  function as(socket: FakeSocket) {
    return socket as unknown as WebSocket;
  }

  it('acks a subscription, then sends the latest VWAP and each new one', () => {
    vwap$.next(rolling(2000_000000n));
    const client = connect();

    gateway.subscribe(as(client), { topic: 'vwap' });
    vwap$.next(rolling(2001_500000n));

    expect(client.sent).toEqual([
      { event: 'subscribed', data: { topic: 'vwap' } },
      {
        event: 'vwap',
        data: expect.objectContaining({ price: '2000.000000' }) as object,
      },
      {
        event: 'vwap',
        data: expect.objectContaining({ price: '2001.500000' }) as object,
      },
    ]);
  });

  it("sends a source's volume ticks, and only that source's", () => {
    const client = connect();
    gateway.subscribe(as(client), { topic: 'volume/uniswap-v3' });

    volume$['uniswap-v2'].next(tick('uniswap-v2', 1));
    volume$['uniswap-v3'].next(tick('uniswap-v3', 2));

    expect(client.sent.slice(1)).toEqual([
      {
        event: 'volume',
        data: expect.objectContaining({
          source: 'uniswap-v3',
          baseVolume: '2.000000000000000000',
        }) as object,
      },
    ]);
  });

  it('takes many topics per client, and a second subscribe to one is a no-op', () => {
    const client = connect();
    gateway.subscribe(as(client), { topic: 'vwap' });
    gateway.subscribe(as(client), { topic: 'volume/coinbase' });
    gateway.subscribe(as(client), { topic: 'volume/coinbase' }); // again

    volume$.coinbase.next(tick('coinbase', 1));
    vwap$.next(rolling(2000_000000n));

    expect(client.events()).toEqual([
      'subscribed',
      'subscribed',
      'subscribed',
      'volume', // once, not twice
      'vwap',
    ]);
    expect(volumeSubscribers.get('coinbase')).toBe(1);
  });

  it('stops a topic on unsubscribe, and keeps the others', () => {
    const client = connect();
    gateway.subscribe(as(client), { topic: 'vwap' });
    gateway.subscribe(as(client), { topic: 'volume/uniswap-v4' });

    gateway.unsubscribe(as(client), { topic: 'volume/uniswap-v4' });
    volume$['uniswap-v4'].next(tick('uniswap-v4', 1));
    vwap$.next(rolling(2000_000000n));

    expect(client.events()).toEqual([
      'subscribed',
      'subscribed',
      'unsubscribed',
      'vwap',
    ]);
    expect(volume$['uniswap-v4'].observed).toBe(false);
  });

  it('keeps clients apart', () => {
    const a = connect();
    const b = connect();
    gateway.subscribe(as(a), { topic: 'volume/uniswap-v2' });
    gateway.subscribe(as(b), { topic: 'vwap' });

    volume$['uniswap-v2'].next(tick('uniswap-v2', 1));

    expect(a.events()).toEqual(['subscribed', 'volume']);
    expect(b.events()).toEqual(['subscribed']);
  });

  it.each([
    ['an unknown topic', { topic: 'volume/binance' }, '"volume/binance"'],
    ['no topic', {}, 'null'],
    ['no data', undefined, 'null'],
    ['a topic that is not a string', { topic: 42 }, '42'],
  ])(
    'answers a subscribe with %s with an error listing the topics',
    (_, body, named) => {
      const client = connect();
      gateway.subscribe(as(client), body);

      expect(client.sent).toEqual([
        {
          event: 'error',
          data: {
            message: `Cannot subscribe ${named}: send { "event": "subscribe", "data": { "topic": … } } with one of the topics`,
            topics: [...VWAP_TOPICS],
          },
        },
      ]);
    },
  );

  it('lists every topic: the VWAP and each source’s volume', () => {
    expect([...VWAP_TOPICS]).toEqual([
      'vwap',
      'volume/coinbase',
      'volume/uniswap-v2',
      'volume/uniswap-v3',
      'volume/uniswap-v4',
    ]);
  });

  it('sends nothing to a socket that is no longer open', () => {
    const client = connect();
    gateway.subscribe(as(client), { topic: 'vwap' });
    client.readyState = WebSocket.CLOSING;

    vwap$.next(rolling(2000_000000n));

    expect(client.events()).toEqual(['subscribed']);
  });

  it('ends all of a client’s subscriptions when it disconnects', () => {
    const client = connect();
    gateway.subscribe(as(client), { topic: 'vwap' });
    gateway.subscribe(as(client), { topic: 'volume/coinbase' });
    expect(vwap$.observed).toBe(true);

    gateway.handleDisconnect(as(client));

    expect(vwap$.observed).toBe(false);
    expect(volume$.coinbase.observed).toBe(false);
  });
});

describe('isAllowedOrigin', () => {
  it('accepts the thin clients’ origins, and clients that send none', () => {
    expect(isAllowedOrigin('http://127.0.0.1:5500')).toBe(true);
    expect(isAllowedOrigin('http://localhost:63342')).toBe(true);
    expect(isAllowedOrigin(undefined)).toBe(true);
  });

  it('refuses any other origin', () => {
    expect(isAllowedOrigin('https://evil.example')).toBe(false);
    expect(isAllowedOrigin('http://127.0.0.1:5501')).toBe(false);
  });
});

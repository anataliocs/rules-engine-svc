import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WsResponse,
} from '@nestjs/websockets';
import { map, Observable, Subscription } from 'rxjs';
import { WebSocket } from 'ws';

import { isAllowedOrigin } from '../app.setup';
import { PRICE_SOURCES } from '../common/dto/price-update';
import { RollingVwapDto } from './dto/rolling-vwap';
import { VolumeTick } from './dto/volume-tick';
import { toRollingVwapDto } from './rolling-vwap';
import { VolumeService } from './volume.service';
import { VwapService } from './vwap.service';

/** Where the gateway listens, on the app's HTTP port. */
export const VWAP_WS_PATH = '/vwap/ws';

/** What a client can subscribe to: the rolling VWAP, or one source's volume. */
export const VWAP_TOPICS = [
  'vwap',
  ...PRICE_SOURCES.map((source) => `volume/${source}` as const),
] as const;
export type VwapTopic = (typeof VWAP_TOPICS)[number];

const isTopic = (topic: unknown): topic is VwapTopic =>
  typeof topic === 'string' &&
  (VWAP_TOPICS as readonly string[]).includes(topic);

/** A message from the server: `{ "event": …, "data": … }`. */
export type VwapServerMessage =
  | WsResponse<RollingVwapDto> // event: 'vwap'
  | WsResponse<VolumeTick> // event: 'volume'
  | WsResponse<{ topic: VwapTopic }> // event: 'subscribed' | 'unsubscribed'
  | WsResponse<{ message: string; topics: readonly string[] }>; // event: 'error'

/**
 * The VWAP streams over WebSocket, at `ws://host:port/vwap/ws`, next to the
 * SSE endpoints. A client sends
 *
 * ```json
 * { "event": "subscribe", "data": { "topic": "vwap" } }
 * { "event": "subscribe", "data": { "topic": "volume/uniswap-v3" } }
 * { "event": "unsubscribe", "data": { "topic": "vwap" } }
 * ```
 *
 * and gets `subscribed`/`unsubscribed` acks, then `vwap` (a
 * `RollingVwapDto`) and `volume` (a `VolumeTick`) messages, each
 * `{ "event", "data" }`. Any number of topics per connection; subscribing
 * twice is a no-op. A bad request gets an `error` message. Topics are the
 * services' shared streams, as over SSE: the latest VWAP is sent on
 * subscribe; volume only from then on.
 *
 * Browsers are accepted only from the thin clients' origins
 * (`isAllowedOrigin`); the handshake of any other gets a 401.
 */
@WebSocketGateway({
  path: VWAP_WS_PATH,
  verifyClient: ({ origin }: { origin?: string }) => isAllowedOrigin(origin),
})
export class VwapGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(VwapGateway.name);
  private readonly topics: Record<VwapTopic, Observable<VwapServerMessage>>;
  /** Each connected client's subscriptions, by topic. */
  private readonly clients = new Map<WebSocket, Map<VwapTopic, Subscription>>();

  constructor(volumeService: VolumeService, vwapService: VwapService) {
    this.topics = Object.fromEntries([
      [
        'vwap',
        vwapService.ethUsdcVwap$.pipe(
          map((vwap) => ({ event: 'vwap', data: toRollingVwapDto(vwap) })),
        ),
      ],
      ...PRICE_SOURCES.map((source) => [
        `volume/${source}`,
        volumeService
          .volume$(source)
          .pipe(map((tick) => ({ event: 'volume', data: tick }))),
      ]),
    ]) as Record<VwapTopic, Observable<VwapServerMessage>>;
  }

  handleConnection(client: WebSocket): void {
    this.clients.set(client, new Map());
  }

  handleDisconnect(client: WebSocket): void {
    this.clients
      .get(client)
      ?.forEach((subscription) => subscription.unsubscribe());
    this.clients.delete(client);
  }

  /** `{ "event": "subscribe", "data": { "topic": "vwap" } }` */
  @SubscribeMessage('subscribe')
  subscribe(
    @ConnectedSocket() client: WebSocket,
    @MessageBody() body: unknown,
  ): void {
    const topic = this.topicOf(client, body, 'subscribe');
    if (!topic) return;
    const subscriptions = this.subscriptionsOf(client);
    // The ack goes first: subscribing to the VWAP sends the latest at once.
    send(client, { event: 'subscribed', data: { topic } });
    if (subscriptions.has(topic)) return;
    subscriptions.set(
      topic,
      this.topics[topic].subscribe({
        next: (message) => send(client, message),
        error: (err: Error) =>
          this.logger.warn(`Topic ${topic} failed: ${err.message}`),
      }),
    );
  }

  /** `{ "event": "unsubscribe", "data": { "topic": "vwap" } }` */
  @SubscribeMessage('unsubscribe')
  unsubscribe(
    @ConnectedSocket() client: WebSocket,
    @MessageBody() body: unknown,
  ): void {
    const topic = this.topicOf(client, body, 'unsubscribe');
    if (!topic) return;
    const subscriptions = this.subscriptionsOf(client);
    subscriptions.get(topic)?.unsubscribe();
    subscriptions.delete(topic);
    send(client, { event: 'unsubscribed', data: { topic } });
  }

  /** The topic a message names, or `undefined` after telling the client why not. */
  private topicOf(
    client: WebSocket,
    body: unknown,
    action: string,
  ): VwapTopic | undefined {
    const topic = (body as { topic?: unknown } | null | undefined)?.topic;
    if (isTopic(topic)) return topic;
    send(client, {
      event: 'error',
      data: {
        message: `Cannot ${action} ${JSON.stringify(topic ?? null)}: send { "event": "${action}", "data": { "topic": … } } with one of the topics`,
        topics: VWAP_TOPICS,
      },
    });
    return undefined;
  }

  private subscriptionsOf(client: WebSocket): Map<VwapTopic, Subscription> {
    let subscriptions = this.clients.get(client);
    if (!subscriptions) {
      subscriptions = new Map();
      this.clients.set(client, subscriptions);
    }
    return subscriptions;
  }
}

/** Sends `message` as JSON, unless the socket is no longer open. */
function send(client: WebSocket, message: VwapServerMessage): void {
  if (client.readyState === WebSocket.OPEN)
    client.send(JSON.stringify(message));
}

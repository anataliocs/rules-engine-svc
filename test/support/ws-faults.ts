import {
  CreatedProxy,
  StartedToxiProxyContainer,
  ToxiProxyContainer,
} from '@testcontainers/toxiproxy';
import { StartedNetwork } from 'testcontainers';

import { ANVIL_ALIAS, ANVIL_PORT } from './ethers-anvil';

/**
 * Toxiproxy as a fault-injecting TCP proxy in front of anvil, for the app's
 * WebSocket (`ETHERS_WS_RPC_URL`: `eth_subscribe` and its notifications):
 *
 *   app ──ws──▶ Toxiproxy :8666 ──tcp──▶ anvil:8545   (shared Docker network)
 *
 * WireMock can't proxy WebSockets. Toxiproxy works below them, on the TCP
 * stream, so its toxics hit live connections: latency, a connection cut
 * after N bytes (mid-frame), a TCP reset. Toxics added to a proxy apply to
 * its open connections too.
 */

/** Pinned for reproducible tests. */
export const TOXIPROXY_IMAGE = 'ghcr.io/shopify/toxiproxy:2.12.0';

export interface AnvilWsProxy {
  toxiproxy: StartedToxiProxyContainer;
  proxy: CreatedProxy;
  /** `ws://` URL of the proxy, as seen from the host (the app). */
  wsUrl: string;
  /** Toxics added by `addToxic`, removed by `removeAllToxics`. */
  toxics: Toxic[];
}

type Toxic = { remove(): Promise<void> };

/** Starts Toxiproxy on `network` with one proxy to anvil's WebSocket. */
export async function startAnvilWsProxy(
  network: StartedNetwork,
): Promise<AnvilWsProxy> {
  const toxiproxy = await new ToxiProxyContainer(TOXIPROXY_IMAGE)
    .withNetwork(network)
    .start();
  const proxy = await toxiproxy.createProxy({
    name: 'anvil-ws',
    upstream: `${ANVIL_ALIAS}:${ANVIL_PORT}`,
  });
  return {
    toxiproxy,
    proxy,
    wsUrl: `ws://${proxy.host}:${proxy.port}`,
    toxics: [],
  };
}

/** A toxic: what it does, in which direction, with its attributes. */
interface ToxicBody<T> {
  type: 'latency' | 'limit_data' | 'reset_peer' | 'timeout';
  stream: 'upstream' | 'downstream';
  attributes: T;
}

let toxicCount = 0;

/** Adds a toxic to every connection (`toxicity: 1`). Returns it, for `remove()`. */
export async function addToxic(
  ws: AnvilWsProxy,
  body: ToxicBody<object>,
): Promise<Toxic> {
  const toxic = await ws.proxy.instance.addToxic<object>({
    ...body,
    name: `${body.type}-${++toxicCount}`,
    toxicity: 1,
  });
  ws.toxics.push(toxic);
  return toxic;
}

/** Removes the toxics `addToxic` added that are still there. */
export async function removeAllToxics(ws: AnvilWsProxy): Promise<void> {
  const toxics = ws.toxics.splice(0);
  await Promise.allSettled(toxics.map((toxic) => toxic.remove()));
}

/** `latency` ms added to everything anvil sends the app. */
export const wsLatency = (
  latency: number,
): ToxicBody<{ latency: number; jitter: number }> => ({
  type: 'latency',
  stream: 'downstream',
  attributes: { latency, jitter: 0 },
});

/** Closes the connection once `bytes` more bytes reach the app: cuts the next frame. */
export const wsCutAfter = (bytes: number): ToxicBody<{ bytes: number }> => ({
  type: 'limit_data',
  stream: 'downstream',
  attributes: { bytes },
});

/** TCP RST on the connection (Connection reset by peer). */
export const wsResetPeer = (): ToxicBody<{ timeout: number }> => ({
  type: 'reset_peer',
  stream: 'downstream',
  attributes: { timeout: 0 },
});

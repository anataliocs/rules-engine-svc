import { INestApplication } from '@nestjs/common';
import { WsAdapter } from '@nestjs/platform-ws';

/**
 * Origins of the local thin clients: WebStorm's built-in server
 * (63342/63343), VS Code's Live Server (5500), and the app itself.
 * CORS allows them for SSE; the WebSocket gateways accept browsers only
 * from them (see `isAllowedOrigin`).
 */
//TODO only allow these in local and dev envs
export const ALLOWED_ORIGINS: readonly string[] = [
  'http://localhost:3000',
  'http://localhost:63342',
  'http://localhost:63343',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
];

/**
 * Whether a WebSocket handshake from `origin` is accepted. Browsers always
 * send an `Origin`, and don't apply CORS to WebSockets, so this check is
 * what keeps other sites' pages off the stream. Clients that aren't
 * browsers (scripts, services) send none, and are accepted.
 */
export const isAllowedOrigin = (origin: string | undefined): boolean =>
  origin === undefined || ALLOWED_ORIGINS.includes(origin);

/**
 * What every way of running the app needs, in `main.ts` and in tests:
 * CORS for the thin clients, and the `ws` adapter for the WebSocket
 * gateways (plain WebSocket, no Socket.IO client needed).
 */
export function setupApp(app: INestApplication): void {
  app.enableCors({ origin: [...ALLOWED_ORIGINS], methods: ['GET'] });
  app.useWebSocketAdapter(new WsAdapter(app));
}

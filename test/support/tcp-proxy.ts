import { createServer, Server, Socket } from 'node:net';
import { AddressInfo } from 'node:net';

/**
 * A local TCP proxy in front of a node's WebSocket port, to cut the app's
 * connection mid-test:
 *
 *   app ──ws──▶ TcpProxy (127.0.0.1:random) ──▶ anvil
 *
 * WireMock can't proxy WebSockets, so this stands in for `rpc-faults.ts` in
 * the reference repo. Bytes pass through untouched.
 */
export class TcpProxy {
  private readonly sockets = new Set<Socket>();
  /** Connections accepted since start, including dropped ones. */
  connections = 0;

  private constructor(private readonly server: Server) {}

  /** Proxies `target` (a `ws://host:port` URL). */
  static async start(target: string): Promise<TcpProxy> {
    const { hostname, port } = new URL(target);
    const server = createServer();
    const proxy = new TcpProxy(server);
    server.on('connection', (client) => {
      proxy.connections++;
      const upstream = new Socket().connect(Number(port), hostname);
      for (const [a, b] of [
        [client, upstream],
        [upstream, client],
      ]) {
        proxy.sockets.add(a);
        a.pipe(b);
        a.on('error', () => b.destroy());
        a.on('close', () => {
          proxy.sockets.delete(a);
          b.destroy();
        });
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    return proxy;
  }

  /** `ws://` URL the app should connect to. */
  get wsUrl(): string {
    const { port } = this.server.address() as AddressInfo;
    return `ws://127.0.0.1:${port}`;
  }

  /** Resets every open connection, as a network drop would. */
  dropConnections(): void {
    this.sockets.forEach((s) => s.resetAndDestroy());
  }

  async close(): Promise<void> {
    this.dropConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

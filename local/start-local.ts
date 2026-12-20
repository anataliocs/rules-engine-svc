import { spawn } from 'node:child_process';

import { localAppEnv, mockLog, startMockUpstreams } from './mock-upstreams';

/**
 * `pnpm start:local`: starts the upstream stand-ins, then `pnpm start:dev`
 * with `localAppEnv` (the app in watch mode, pointed at the stand-ins).
 * Ctrl-C stops both. See README, "Local mode".
 */
async function main() {
  const upstreams = await startMockUpstreams({ log: mockLog }).catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        throw new Error(
          `${err.message}: a stand-in's port is taken. Stop whatever uses it, or set MOCK_COINBASE_PORT / MOCK_RPC_PORT.`,
        );
      }
      throw err;
    },
  );
  mockLog(`Coinbase REST stand-in: ${upstreams.coinbase.url}`);
  mockLog(`Ethereum JSON-RPC stand-in: ${upstreams.chain.url}`);
  mockLog('Starting the app in local mode (pnpm start:dev)…');

  // Run through the pnpm that started us when there is one.
  const pnpm = process.env.npm_execpath;
  const [command, args] = pnpm?.endsWith('.cjs')
    ? [process.execPath, [pnpm, 'run', 'start:dev']]
    : ['pnpm', ['run', 'start:dev']];
  const app = spawn(command, args, {
    stdio: 'inherit',
    env: { ...process.env, ...localAppEnv(upstreams) },
    shell: process.platform === 'win32',
  });

  // Ctrl-C reaches the app too (same process group); a signal sent to this
  // process only is passed on. Either way, the stand-ins stop once it exits,
  // and a stop that was asked for is a clean exit.
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      stopping = true;
      app.kill(signal);
    });
  }
  app.once('exit', (code) => {
    void upstreams
      .close()
      .finally(() => process.exit(stopping ? 0 : (code ?? 1)));
  });
}

main().catch((err: Error) => {
  console.error(`[mock] ${err.message}`);
  process.exit(1);
});

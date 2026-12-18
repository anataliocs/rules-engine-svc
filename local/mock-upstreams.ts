import {
  UNISWAP_V2_USDC_WETH_PAIR,
  UNISWAP_V3_USDC_WETH_POOL,
  UNISWAP_V4_ETH_USDC_POOL_KEY,
  UNISWAP_V4_POOL_MANAGER,
  UNISWAP_V4_STATE_VIEW,
} from '../src/ethers/ethers.service';
import { MockChain, startMockChain } from './mock-chain';
import { MockCoinbase, startMockCoinbase } from './mock-coinbase';

/**
 * Local mode: stand-ins for every upstream (Coinbase REST and an Ethereum
 * JSON-RPC node), so the app runs with no network access and no keys.
 *
 * `pnpm start:local` starts them and the app in watch mode, pointed at them
 * (`start-local.ts`); `pnpm mock:upstreams` starts only the stand-ins, e.g.
 * to run the app from an IDE debugger with `localAppEnv`'s variables.
 */
export interface MockUpstreamsOptions {
  /** Coinbase REST stand-in port (`0` picks a free one). Default `MOCK_COINBASE_PORT` or 8081 */
  coinbasePort?: number;
  /** Ethereum JSON-RPC stand-in port (`0` picks a free one). Default `MOCK_RPC_PORT` or 8545 */
  rpcPort?: number;
  /** Push an on-chain event every `eventMs` (`0`: never). Default `MOCK_EVENT_MS` or 2000 */
  eventMs?: number;
  /** Answer every Nth Coinbase price poll with BTC-USDC (`0`: never). Default `MOCK_WRONG_PAIR_EVERY` or 0 */
  wrongPairEvery?: number;
  log?: (message: string) => void;
}

export interface MockUpstreams {
  coinbase: MockCoinbase;
  chain: MockChain;
  close(): Promise<void>;
}

const envNumber = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer; got "${raw}"`);
  }
  return value;
};

export async function startMockUpstreams({
  coinbasePort = envNumber('MOCK_COINBASE_PORT', 8081),
  rpcPort = envNumber('MOCK_RPC_PORT', 8545),
  eventMs = envNumber('MOCK_EVENT_MS', 2000),
  wrongPairEvery = envNumber('MOCK_WRONG_PAIR_EVERY', 0),
  log = () => undefined,
}: MockUpstreamsOptions = {}): Promise<MockUpstreams> {
  const coinbase = await startMockCoinbase({
    port: coinbasePort,
    wrongPairEvery,
    log,
  });
  let chain: MockChain;
  try {
    chain = await startMockChain({ port: rpcPort, eventMs, log });
  } catch (err) {
    await coinbase.close();
    throw err;
  }
  return {
    coinbase,
    chain,
    close: async () => {
      await Promise.all([coinbase.close(), chain.close()]);
    },
  };
}

/**
 * The app's environment for local mode: every upstream URL pointed at the
 * stand-ins, and every on-chain address and pool setting pinned to what the
 * mock chain serves. Set in the app's process environment, these override
 * `.env` / `.env.dev.local`, so a real RPC or HTTP node configured there is
 * not used.
 */
export function localAppEnv({
  coinbase,
  chain,
}: Pick<MockUpstreams, 'coinbase' | 'chain'>): Record<string, string> {
  const key = UNISWAP_V4_ETH_USDC_POOL_KEY;
  return {
    COINBASE_API_BASE_URL: coinbase.url,
    COINBASE_EXCHANGE_API_BASE_URL: coinbase.url,
    COINBASE_PRODUCT_ID: 'ETH-USDC',
    COINBASE_API_KEY: '',
    COINBASE_API_SECRET: '',
    ETHERS_WS_RPC_URL: chain.url,
    ETHERS_HTTP_RPC_URL: '', // reads go over the mock's WebSocket too
    ETHERS_PAIR_ADDRESS: UNISWAP_V2_USDC_WETH_PAIR,
    ETHERS_V3_POOL_ADDRESS: UNISWAP_V3_USDC_WETH_POOL,
    ETHERS_V4_POOL_MANAGER_ADDRESS: UNISWAP_V4_POOL_MANAGER,
    ETHERS_V4_STATE_VIEW_ADDRESS: UNISWAP_V4_STATE_VIEW,
    ETHERS_V4_POOL_FEE: String(key.fee),
    ETHERS_V4_POOL_TICK_SPACING: String(key.tickSpacing),
    ETHERS_V4_POOL_HOOKS: key.hooks,
  };
}

/** Prefixes each line with the time and `[mock]`. */
export const mockLog = (message: string) =>
  console.log(`${new Date().toISOString().slice(11, 19)} [mock] ${message}`);

/** `pnpm mock:upstreams`: only the stand-ins, until Ctrl-C. */
async function main() {
  const upstreams = await startMockUpstreams({ log: mockLog });
  const env = localAppEnv(upstreams);
  mockLog(`Coinbase REST stand-in: ${upstreams.coinbase.url}`);
  mockLog(`Ethereum JSON-RPC stand-in: ${upstreams.chain.url}`);
  mockLog('Run the app with:');
  console.log(
    Object.entries(env)
      .map(([name, value]) => `  ${name}=${value}`)
      .join(' \\\n') + ' \\\n  pnpm start:dev',
  );
  const stop = () => void upstreams.close().then(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (require.main === module) {
  main().catch((err: Error) => {
    console.error(`[mock] ${err.message}`);
    process.exit(1);
  });
}

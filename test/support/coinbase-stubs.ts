import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  StartedWiremockContainer,
  WiremockContainer,
  WiremockRequestCriteria,
  WiremockStubMapping,
} from '@hellaweb3/wiremock-testcontainers-nodejs';

/**
 * WireMock stands in for both Coinbase APIs, whose paths don't overlap:
 *
 *   Advanced Trade (api.coinbase.com)          /api/v3/brokerage/...
 *   Exchange       (api.exchange.coinbase.com) /products/...
 *
 *   app ──▶ WireMock ──▶ recorded responses (test/__mocks__/wiremock)
 *
 * `useCoinbaseWiremock()` points both SDK clients at it via env vars.
 *
 * The recorded stubs answer every request by default. A test that needs a
 * different price or a failure adds a higher-priority stub at runtime with
 * `addStubs()`; `wiremock.reset()` drops it again.
 */

/** Pinned for reproducible tests. */
export const WIREMOCK_IMAGE = 'wiremock/wiremock:3.13.2';

const MOCKS_DIR = join(__dirname, '..', '__mocks__', 'wiremock');

export const TIME_PATH = '/api/v3/brokerage/time';
export const ETH_USDC_PRODUCT_PATH =
  '/api/v3/brokerage/market/products/ETH-USDC';

interface RecordedProduct {
  product_id: string;
  base_currency_id: string;
  quote_currency_id: string;
  price: string;
  price_percentage_change_24h: string;
  [field: string]: unknown;
}

/** The recorded Coinbase public product response for ETH-USDC. */
export const RECORDED_ETH_USDC = JSON.parse(
  readFileSync(
    join(MOCKS_DIR, '__files', 'body-market-products-eth-usdc.json'),
    'utf8',
  ),
) as RecordedProduct;

/**
 * Starts WireMock with the recorded Coinbase stubs and waits until healthy.
 * `configure` can add to the container first, e.g. a Docker network and the
 * JSON-RPC proxy mapping (`test/support/rpc-faults.ts`).
 */
export async function startCoinbaseWiremock(
  configure: (container: WiremockContainer) => WiremockContainer = (c) => c,
): Promise<StartedWiremockContainer> {
  const wiremock = await configure(
    new WiremockContainer(WIREMOCK_IMAGE).withMappings(MOCKS_DIR),
  ).start();
  await wiremock.waitUntilReady();
  return wiremock;
}

/** Env vars that point each Coinbase SDK client at a base URL. */
const BASE_URL_ENV = [
  'COINBASE_API_BASE_URL',
  'COINBASE_EXCHANGE_API_BASE_URL',
] as const;

/**
 * Point every Coinbase SDK client at `wiremock`. Call it before booting
 * `AppModule`, because each SDK calls its API in `onModuleInit`. Returns a
 * function that restores the env.
 */
export function useCoinbaseWiremock(
  wiremock: StartedWiremockContainer,
): () => void {
  for (const name of BASE_URL_ENV) process.env[name] = wiremock.rpcUrl;
  return () => BASE_URL_ENV.forEach((name) => delete process.env[name]);
}

export const ETH_USD_PRODUCT_PATH = '/products/ETH-USD';
export const ETH_USD_CANDLES_PATH = '/products/ETH-USD/candles';

/** `[time, low, high, open, close, volume]`, newest first. */
export type RecordedCandle = [number, number, number, number, number, number];

/** The recorded Exchange API 1-minute candles for ETH-USD (5 most recent). */
export const RECORDED_ETH_USD_CANDLES = JSON.parse(
  readFileSync(
    join(MOCKS_DIR, '__files', 'body-exchange-products-eth-usd-candles.json'),
    'utf8',
  ),
) as RecordedCandle[];

/** Journal criteria for ETH-USD 1-minute candle polls. */
export const ethUsdCandlePolls: WiremockRequestCriteria = {
  method: 'GET',
  urlPath: ETH_USD_CANDLES_PATH,
  queryParameters: { granularity: { equalTo: '60' } },
};

/** Journal criteria for the Exchange SDK's startup product check. */
export const exchangeProductCalls: WiremockRequestCriteria = {
  method: 'GET',
  url: ETH_USD_PRODUCT_PATH,
};

/** A 200 candles response with `candles` (newest first). */
export function candles(...candles: RecordedCandle[]): object {
  return { status: 200, jsonBody: candles };
}

/** Journal criteria for ETH-USDC price polls. */
export const ethUsdcPolls: WiremockRequestCriteria = {
  method: 'GET',
  url: ETH_USDC_PRODUCT_PATH,
};

/** Journal criteria for the SDK's startup health check. */
export const serverTimeCalls: WiremockRequestCriteria = {
  method: 'GET',
  url: TIME_PATH,
};

/**
 * A stub answering `request` with `response`, overriding the recorded stub
 * (priority 1 beats WireMock's default of 5). `extra` passes stub fields such
 * as `scenarioName` through.
 */
export function stubReturns(
  request: WiremockRequestCriteria,
  response: object,
  extra: Record<string, unknown> = {},
): WiremockStubMapping {
  return { priority: 1, request, response, ...extra };
}

/** `stubReturns` for ETH-USDC price polls. */
export function ethUsdcPollReturns(
  response: object,
  extra: Record<string, unknown> = {},
): WiremockStubMapping {
  return stubReturns(ethUsdcPolls, response, extra);
}

/** A 200 response: the recorded product with its price replaced. */
export function priced(price: string): object {
  return { status: 200, jsonBody: { ...RECORDED_ETH_USDC, price } };
}

/**
 * Chains `responses` into a WireMock scenario: the n-th ETH-USDC price poll
 * gets the n-th response, and the last one repeats.
 */
export function pollSequence(
  scenarioName: string,
  ...responses: object[]
): WiremockStubMapping[] {
  return requestSequence(ethUsdcPolls, scenarioName, ...responses);
}

/** `pollSequence` for any `request`. */
export function requestSequence(
  request: WiremockRequestCriteria,
  scenarioName: string,
  ...responses: object[]
): WiremockStubMapping[] {
  const state = (i: number) => (i === 0 ? 'Started' : `poll-${i}`);
  return responses.map((response, i) =>
    stubReturns(request, response, {
      scenarioName,
      requiredScenarioState: state(i),
      ...(i < responses.length - 1 ? { newScenarioState: state(i + 1) } : {}),
    }),
  );
}

/** Registers stubs at runtime via WireMock's admin API. */
export async function addStubs(
  wiremock: StartedWiremockContainer,
  ...stubs: WiremockStubMapping[]
): Promise<void> {
  for (const stub of stubs) {
    const res = await fetch(wiremock.getMappingUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(stub),
    });
    if (!res.ok) {
      throw new Error(
        `WireMock rejected stub (${res.status}): ${await res.text()}`,
      );
    }
  }
}

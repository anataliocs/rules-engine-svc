import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  StartedWiremockContainer,
  WiremockContainer,
  WiremockRequestCriteria,
  WiremockStubMapping,
} from '@hellaweb3/wiremock-testcontainers-nodejs';

/**
 * WireMock stands in for https://api.coinbase.com. The app's Coinbase client
 * is pointed at it via `COINBASE_API_BASE_URL`.
 *
 *   app ──▶ WireMock ──▶ recorded responses (test/__mocks__/wiremock)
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

/** Starts WireMock with the recorded Coinbase stubs and waits until healthy. */
export async function startCoinbaseWiremock(): Promise<StartedWiremockContainer> {
  const wiremock = await new WiremockContainer(WIREMOCK_IMAGE)
    .withMappings(MOCKS_DIR)
    .start();
  await wiremock.waitUntilReady();
  return wiremock;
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
 * A stub answering ETH-USDC polls with `response`, overriding the recorded
 * stub (priority 1 beats WireMock's default of 5). `extra` passes stub fields
 * such as `scenarioName` through.
 */
export function ethUsdcPollReturns(
  response: object,
  extra: Record<string, unknown> = {},
): WiremockStubMapping {
  return { priority: 1, request: ethUsdcPolls, response, ...extra };
}

/** A 200 response: the recorded product with its price replaced. */
export function priced(price: string): object {
  return { status: 200, jsonBody: { ...RECORDED_ETH_USDC, price } };
}

/**
 * Chains `responses` into a WireMock scenario: the n-th poll gets the n-th
 * response, and the last one repeats.
 */
export function pollSequence(
  scenarioName: string,
  ...responses: object[]
): WiremockStubMapping[] {
  const state = (i: number) => (i === 0 ? 'Started' : `poll-${i}`);
  return responses.map((response, i) =>
    ethUsdcPollReturns(response, {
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

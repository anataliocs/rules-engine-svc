import type {
  StartedWiremockContainer,
  WiremockRequestCriteria,
  WiremockStubMapping,
} from '@hellaweb3/wiremock-testcontainers-nodejs';

import { ANVIL_ALIAS, ANVIL_PORT } from './ethers-anvil';

/**
 * WireMock as a fault-injecting reverse proxy in front of anvil, for the
 * app's HTTP JSON-RPC reads (`ETHERS_HTTP_RPC_URL`):
 *
 *   app ──HTTP──▶ WireMock `/rpc` ──proxy──▶ anvil:8545   (shared Docker network)
 *
 * Anvil produces every JSON-RPC response; WireMock only forwards them, unless
 * a higher-priority fault stub, added at runtime per test and dropped again
 * by `wiremock.reset()`, intercepts calls to one method or contract function.
 * WireMock proxies HTTP only: the WebSocket goes through Toxiproxy
 * (`test/support/ws-faults.ts`).
 *
 * Adapted from the reference repo's test/support/rpc-faults.ts and
 * https://hellalabs.dev/on-chain-chaos-engineering-ethereum-wiremock-anvil/
 */

/** Path the app's HTTP provider is pointed at on the WireMock container. */
export const RPC_PATH = '/rpc';

/** Transparent proxy: everything under `/rpc` is forwarded to anvil. */
export const PROXY_TO_ANVIL: WiremockStubMapping = {
  priority: 100,
  request: { method: 'ANY', urlPath: RPC_PATH },
  response: {
    proxyBaseUrl: `http://${ANVIL_ALIAS}:${ANVIL_PORT}`,
    proxyUrlPrefixToRemove: RPC_PATH,
  },
};

/** 4-byte selectors of the contract reads the app makes with `eth_call`. */
export const SELECTORS = {
  getReserves: '0x0902f1ac',
  slot0: '0x3850c7bd',
  tickBitmap: '0x5339c296',
  ticks: '0xf30dba93',
} as const;

/**
 * Journal criteria for HTTP requests calling `method`. The app sends one call
 * per request (`batchMaxCount: 1`), and ethers serialises JSON without
 * whitespace.
 */
export function callsTo(method: string): WiremockRequestCriteria {
  return {
    method: 'POST',
    urlPath: RPC_PATH,
    bodyPatterns: [{ contains: `"method":"${method}"` }],
  };
}

/** Journal criteria for `eth_call`s of one contract function, by selector. */
export function contractCalls(
  selector: (typeof SELECTORS)[keyof typeof SELECTORS],
): WiremockRequestCriteria {
  return {
    method: 'POST',
    urlPath: RPC_PATH,
    bodyPatterns: [
      { contains: '"method":"eth_call"' },
      { contains: `"data":"${selector}` },
    ],
  };
}

/**
 * A stub overriding every request matching `request` with `response` (a
 * status, a WireMock `fault`, a delayed proxy…). `extra` passes stub fields
 * such as `scenarioName` through.
 *
 * Never target `eth_chainId`: the app checks it at boot and would not start.
 */
export function failCalls(
  request: WiremockRequestCriteria,
  response: object,
  extra: Record<string, unknown> = {},
): WiremockStubMapping {
  return { priority: 1, request, response, ...extra };
}

/** `failCalls` that fails only the first matching request, then lets the proxy answer. */
export function failOnce(
  request: WiremockRequestCriteria,
  response: object,
  scenarioName: string,
): WiremockStubMapping {
  return failCalls(request, response, {
    scenarioName,
    requiredScenarioState: 'Started',
    newScenarioState: 'recovered',
  });
}

/** The proxied response, `delayMs` late. */
export const delayedProxy = (delayMs: number): object => ({
  ...PROXY_TO_ANVIL.response,
  fixedDelayMilliseconds: delayMs,
});

/**
 * Registers stubs at runtime and returns their ids (for `removeStub`);
 * `wiremock.reset()` removes them all.
 */
export async function addStubs(
  wiremock: StartedWiremockContainer,
  ...stubs: WiremockStubMapping[]
): Promise<string[]> {
  const ids: string[] = [];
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
    ids.push(((await res.json()) as { id: string }).id);
  }
  return ids;
}

/** Removes one runtime stub: the node "recovers" for that call. */
export async function removeStub(
  wiremock: StartedWiremockContainer,
  id: string,
): Promise<void> {
  const res = await fetch(`${wiremock.getMappingUrl()}/${id}`, {
    method: 'DELETE',
  });
  if (!res.ok) throw new Error(`WireMock DELETE ${id}: ${res.status}`);
}

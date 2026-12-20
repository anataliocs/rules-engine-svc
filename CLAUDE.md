# rules-engine-svc

NestJS 11 service that wraps third-party SDKs/APIs and streams their data to
clients as reactive, non-blocking RxJS streams over Server-Sent Events (SSE).
Current feeds: Coinbase ETH-USDC price (Advanced Trade API), ETH-USD OHLCV
candles (Exchange API), and three on-chain ETH/USDC feeds over one WebSocket RPC
(ethers v6): the Uniswap V2 pair's `Sync` events, the Uniswap V3 pool's
`Swap`/`Mint`/`Burn` events (exact mid from `sqrtPriceX96`, liquidity range,
tick-by-tick execution quotes), and the Uniswap V4 singleton `PoolManager`'s
`Swap`/`ModifyLiquidity`/`ProtocolFeeUpdated` events filtered by `PoolId`,
hydrated via `StateView`. All carry execution quotes per ticket size.

## Commands

```shell
pnpm check          # lint (ESLint + SonarJS) → typecheck → unit tests → build (stops at the first failure)
pnpm start:dev      # watch mode, http://127.0.0.1:3000
pnpm build          # nest build
pnpm lint           # eslint --fix over src+test (sonarjs, eslint-plugin-import, perfectionist import/export sorting, eslint-plugin-promise; CI runs the same config)
npx tsc --noEmit -p tsconfig.json   # typecheck src + test
pnpm test           # unit tests (src/**/*.spec.ts), fake timers, no network
pnpm test:e2e       # e2e (test/*.e2e-spec.ts) – Docker must be running
./scripts/coinbase/sse-curl.sh          # watch the ETH-USDC price stream from a running app
./scripts/coinbase/sse-candles-curl.sh  # watch the ETH-USD candle stream
./scripts/ethers/sse-curl.sh            # watch the on-chain ETH/USDC spot price stream
./scripts/ethers/sse-uniswap-v3-curl.sh # watch the Uniswap V3 price, range and quotes stream
./scripts/ethers/sse-uniswap-v4-curl.sh # watch the Uniswap V4 price, fees, range and quotes stream
./scripts/ethers/build-mock-pair.sh     # recompile test/contracts → test/artifacts (needs forge)
```

Before calling a change done, run `pnpm check`, `npx tsc --noEmit -p tsconfig.json`
(`nest build` doesn't typecheck `test/`) and `pnpm test:e2e`.

## Reference pattern

Every integration follows the pattern of the reference repo and article. Read
them when adding one, and compare the new code to them before calling it done:

- Repo: https://github.com/anataliocs/nestjs-typeorm-full-example
  (`src/etherssdk/`, `src/wormholesdk/`, `src/ethers/ethers.sse.controller.ts`,
  `scripts/ethers/sse-curl.sh`, `client/src/sse/`, `test/ethers.e2e-spec.ts`,
  `test/support/rpc-faults.ts`)
- Article: https://hellalabs.dev/sse-graphql-ethereum-nestjs-thinclient/
- E2E library: `@hellaweb3/wiremock-testcontainers-nodejs`. Its npm page
  blocks fetchers, so read `node_modules/@hellaweb3/wiremock-testcontainers-nodejs/dist/index.d.cts`.

If `gh` has no credentials, clone the public repo into the scratchpad with
`git -c credential.helper= clone --depth 1 <url>`.

## Layout for an integration named `<name>`

```
src/sdk/sdk.common.ts                 # SdkServiceBase, SdkService, CONFIG_OPTIONS (shared)
src/common/message-utils.ts           # buildMessageEvent (shared)
src/common/sse-utils.ts               # sharedPollingSseStream, sharedEventSseStream (shared)
src/<name>sdk/<name>SdkConfig.ts      # config interface (secrets optional, baseUrl override)
src/<name>sdk/<name>.sdk.service.ts   # SDK wrapper
src/<name>sdk/<name>Sdk.module.ts     # dynamic module: registerAsync({ imports, useFactory, inject })
src/<name>/dto/*.ts                   # DTOs emitted to clients
src/<name>/<name>.service.ts          # domain service: SDK → DTO → Observable
src/<name>/<name>.sse.controller.ts   # @Sse endpoints
src/<name>/<name>.module.ts           # imports <Name>SdkModule.registerAsync(...) from ConfigService
scripts/<name>/sse-curl.sh            # curl client
client/src/sse/<name>/<page>.html     # thin client page, named <venue>-<cex|dex>-<api/sdk>-<pair>-<feed>.html
client/src/sse/<name>/js/<page>.js    # page script using SSEConnect
client/src/sse/common/sseConnect.js   # shared EventSource wrapper (reference copy; don't fork)
client/util/utils.js                  # createLink<Name>(data) link builders
test/<name>.e2e-spec.ts               # e2e against WireMock
test/support/<name>-stubs.ts          # container start + stub helpers
test/__mocks__/wiremock/{mappings,__files}/  # recorded API responses
```

One SDK module per upstream client/host. Coinbase has two: `coinbasesdk/`
(Advanced Trade, `CBAdvancedTradeClient`) and `coinbaseexchangesdk/` (Exchange,
`CBExchangeClient`). Both feed one domain service, controller and module.
`etherssdk/` + `ethers/` are the on-chain feeds: one WebSocket RPC node, one
`EthersSdkService` with a `Contract` per venue (V2 pair, V3 pool; V4: the
`PoolManager` for events and the `StateView` lens for reads), one domain
service and controller with an endpoint per venue.

Naming: kebab/dot-case for Nest files (`coinbase.sse.controller.ts`), camelCase
for SDK module/config files (`coinbaseSdk.module.ts`) and client JS.

## Layer rules

**SDK service** (`<name>.sdk.service.ts`)
- `extends SdkServiceBase<Client> implements SdkService`, `@Inject(CONFIG_OPTIONS)` options.
- Build the client in the constructor. In `onModuleInit`, make one cheap
  connectivity call, then call `connected()`. In `onApplicationShutdown`, call `disconnected()`.
- Methods are thin, typed wrappers over the SDK that return Promises. No mapping to DTOs here.
- Config comes from env through `ConfigService` in the feature module's
  `registerAsync`. Always support a `baseUrl` override so e2e tests can point
  the client at WireMock.

**Domain service** (`<name>.service.ts`)
- `readonly _getXJson: () => Promise<Dto>` async arrow: calls the SDK, maps to the DTO.
- `subscribeToXForSse(): (n: number) => Observable<MessageEvent<Dto>>` returns
  `(n) => from(buildMessageEvent<Dto>(n, this._getXJson))`.
- DTOs are plain classes. Keep the upstream's numeric types: decimal strings
  stay strings (Advanced Trade prices), and JSON numbers stay numbers (Exchange candles).
- When the upstream returns nothing usable (e.g. an empty candle list), throw.
  The stream's `catchError` then skips that poll. Never emit `{}`.

**SSE controller** (`<name>.sse.controller.ts`)
- `@Controller('/<name>/sse')`, `@Sse('/<topic>')`, `export default` the class.
- Build each stream **once** in the constructor with `sharedPollingSseStream`
  (`src/common/sse-utils.ts`), and return the same Observable from the handler:
  ```ts
  this.x$ = sharedPollingSseStream(service.subscribeToXForSse(), (d) => d.x, X_POLL_INTERVAL_MS, this.logger);
  ```
  Don't hand-roll the chain. The helper is `timer(0, ms)` → `mergeMap` with a
  per-poll `catchError` → `distinctUntilChanged(key)` → `shareReplay({ bufferSize: 1, refCount: true })`,
  and its doc comment explains why each step is there (including why not `interval` + `startWith`).
- `key` decides what counts as a change. For a record that updates in place
  (the candle still forming), key on every field that can change, not just its id.
- Export the poll interval constant so tests can derive their timeouts from it.

**Push streams (upstream subscriptions, e.g. on-chain events)**: the same
layers, with these differences (reference: `src/ethers/`):
- The SDK service exposes listener registration (`onSync`/`offSync`,
  `onDisconnect`) next to its Promise methods. ethers v6 `WebSocketProvider`
  never reconnects, so the SDK watches the socket's `close`, marks itself
  disconnected, notifies `onDisconnect`, and reopens with backoff. Calls made
  while disconnected must reject at once. Build the provider on
  `GuardedWebSocketProvider` (ethers fires `eth_unsubscribe` without handling it).
- The domain service's `subscribeToXForSse(): Observable<Dto>` subscribes to
  the events **first**, then emits a snapshot, drops anything not newer on
  chain than the last emission (block, log index), and errors on disconnect.
- The controller uses `sharedEventSseStream(source, key, retryBaseMs, retryMaxMs, logger)`:
  `retry` (backoff) → `distinctUntilChanged` → `map` to `MessageEvent` (ids count emissions) → `shareReplay`.
- Validate what you subscribe to at startup (e.g. the pair's tokens), since a
  wrong address gives silently wrong prices.
- Register contract listeners through the SDK's `listen`/`unlisten` registry,
  so every subscription is dropped on `close` the same way.

**Execution quotes** (`src/ethers/execution-quotes.ts`): every venue goes
through `buildExecutionQuotes({ base, quote, mid, lpFeeBps, gasPriceWei, swap })`.
The venue supplies only an exact `Mid` fraction and an in-memory exact-input
`swap`. The builder owns the breakdown (`spotDelta`, `lpFee`,
`priceImpactBps`, `slippageBps`, `allInPrice`, `allInSlippageBps`,
`allInAmount`), so V2 and V3 stay comparable. Quotes are mapped in the domain
service with `concatMap(from(promise))` (I/O: the gas price and any missing
tick state), never in the controller.

**Uniswap V3** (`src/ethers/uniswap-v3-math.ts`): a bigint port of `TickMath`,
`SqrtPriceMath`, `SwapMath`, the bitmap walk and the swap loop. Keep it exact:
it must match QuoterV2 to the wei (`uniswap-v3-math.spec.ts` checks this
against `src/ethers/__fixtures__/uniswap-v3-usdc-weth-pool.json`, recorded
from mainnet). Pure functions throw `MissingTickData` for unloaded state; the
service loads it (pinned to the update's block) and retries, up to
`MAX_TICK_LOADS`. A `Mint`/`Burn` invalidates the tick cache.

**Uniswap V4** (`src/ethers/uniswap-v4-math.ts`): `PoolId`, hook flags, the
fee formula (`protocolFee + lpFee − protocolFee·lpFee/10⁶`, protocol fee per
direction), and V4's `computeSwapStep` and swap loop, reusing V3's tick and
price primitives. It must match V4Quoter to the wei
(`uniswap-v4-math.spec.ts`, fixture `uniswap-v4-eth-usdc-pool.json`). The
pool is configured by its `PoolKey` (`ETHERS_V4_POOL_*`); the module computes
the `PoolId`. Boot refuses a dynamic fee or a hook with swap permissions:
their quotes can't be exact.

**Thin client**
- Plain HTML + ES modules, no build step. Pico CSS v2 from
  `cdn.jsdelivr.net/npm/@picocss/pico@2.0.6`.
- Keep the reference markup ids: `#connection-status`, `#progress-bar`, `#messages`, `#close-connection-button`.
  The layout is `div.grid`: the event log on the left, the feed-specific view on the
  right. Copy `client/src/sse/coinbase/coinbase-cex-advanced-trade-api-eth-usdc-price.html` as the template.
- Page JS: `new SSEConnect(url, createLink<Name>)`. Put any extra UI in an
  additional `eventSource.eventSource.addEventListener('message', ...)` rather
  than changing `sseConnect.js`.
- Served by WebStorm's built-in server (ports 63342/63343). Those origins are
  in `enableCors` in `src/main.ts` (local dev only).

**curl script**: one per stream (`sse-<topic>-curl.sh`), copied from `scripts/coinbase/sse-curl.sh`, with `curl -vs -N -H "Accept: text/event-stream"`,
an overridable `SSE_URL`, and a trailing-slash endpoint URL.

## Testing

**Unit** (`src/**/*.spec.ts`): `Test.createTestingModule` with the SDK service
replaced by `{ provide: XSdkService, useValue: { method: jest.fn() } }`, plus
`jest.useFakeTimers()` and `jest.advanceTimersByTimeAsync()`. Cover mapping, dedupe,
skipped failures, and the shared poll.

**E2E** (`test/*.e2e-spec.ts`), no mocks. A real HTTP API is replaced by WireMock in Docker:
- `beforeAll` (120s timeout): `new WiremockContainer('wiremock/wiremock:3.13.2').withMappings(MOCKS_DIR).start()`,
  then `waitUntilReady()` (both are in `startCoinbaseWiremock()`). Then
  `restoreEnv = useCoinbaseWiremock(wiremock)` points **every** SDK's
  `*_BASE_URL` env var at it. Add any new SDK's env var to `BASE_URL_ENV` in
  `test/support/coinbase-stubs.ts`. One container serves both Coinbase APIs,
  because their paths don't overlap.
- `beforeEach`: boot the full `AppModule` (`createNestApplication()` + `init()`).
- `afterEach`: `app.close()`, then `wiremock.reset()`, which removes runtime stubs and clears the request journal.
- `afterAll`: `restoreEnv()`, then `wiremock.stop()`.
- Any spec that boots `AppModule` must start WireMock **and** anvil
  (`startEthersUpstream()` in `test/support/ethers-anvil.ts`), because every SDK
  calls out in `onModuleInit`. Otherwise the ethers SDK would reach mainnet.
- **Chaos tests** (`test/ethers-chaos.e2e-spec.ts`): anvil, WireMock and
  Toxiproxy (`@testcontainers/toxiproxy`, image pinned in `ws-faults.ts`) on one
  `Network`. The app's HTTP reads (`ETHERS_HTTP_RPC_URL`) go through WireMock's
  `/rpc` proxy (`PROXY_TO_ANVIL`, priority 100, loaded with `withMapping` so
  `reset()` keeps it); the WebSocket goes through Toxiproxy. Inject per test:
  `failCalls(callsTo(method) | contractCalls(SELECTORS.x), response)` at
  priority 1, `failOnce(...)` for a scenario that clears after one request,
  `delayedProxy(ms)`, and `addToxic(ws, wsLatency | wsCutAfter | wsResetPeer)`.
  `afterEach`: `removeAllToxics`, `app.close()`, `wiremock.reset()`. Never
  fault `eth_chainId` (checked at boot). Call `wiremock.resetRequests()` before
  counting calls, so start-up reads don't count.
- WebSocket upstreams (the ethers feed) can't use WireMock. Use anvil
  (`@hellaweb3/foundryanvil-testcontainers-nodejs`, image pinned in
  `ethers-anvil.ts`) with `MockUniswapV2Pair` and `MockUniswapV3Pool`
  deployed, plus `MockUniswapV4PoolManager` and `MockUniswapV4StateView`
  (`deployMockV4`; `useEthersAnvil(wsUrl, { pair, v3Pool, v4 }, httpUrl?)`).
  `setReserves` mines a real `Sync` log; `v3Swap`/`v3Mint` mine real
  `Swap`/`Mint` logs; `v4Swap`/`v4ModifyLiquidity`/`v4SetProtocolFee` mine the
  `PoolManager`'s logs (`v4Swap` takes a `poolId` to emit for another pool). The V3 pool is deployed with the recorded mainnet state
  and ticks; deploy a fresh one per test when a test mints. Cut the socket with `test/support/tcp-proxy.ts`
  (`dropConnections()`). Before mining a tx a test expects to receive, wait
  for the subscription to be live: the first snapshot event (or, in the chaos
  suite, its `eth_blockNumber` in the WireMock journal). `syncListenerCount()`
  / `swapListenerCount()` are ethers' local counts: true before the node has
  confirmed `eth_subscribe` (failure-state.md #4). They're fine once the first
  event arrived. To race a deliberately slow read, mine with
  `sendSetReserves` (no receipt polling). Poll with `waitFor`, never fixed sleeps.
- A test that expects `app.init()` to fail must still `app.close()`: Nest skips
  shutdown hooks on a failed init, and the leaked socket keeps Jest from exiting.
  `failure-state.md` lists the bugs the e2e suite has caught.
- Fixtures in `test/__mocks__/wiremock` are recorded from the real API
  (`mapping-*.json` with a `bodyFileName` pointing to `__files/body-*.json`).
- Per-test behavior: POST priority-1 stubs to `wiremock.getMappingUrl()`
  (`addStubs`, `stubReturns`). Ordered responses use WireMock scenarios
  (`requestSequence(criteria, name, ...responses)`; `pollSequence` for the price).
- Assert upstream calls with `wiremock.countRequests(criteria)`.
- Test the stream directly with `firstValueFrom(controller.x())`. Also test
  real HTTP framing with `app.listen(0)` and `test/support/sse.ts#readSseFrames`.
- Use real timers. Set per-test timeouts as multiples of the exported poll interval.

## Gotchas

- `coinbase-api` → `jose` is ESM-only. Both Jest configs transpile it with
  `tsconfig.jest.json` (`allowJs`, CommonJS) and
  `transformIgnorePatterns: ["/node_modules/(?!\\.pnpm/jose@|jose/)"]`. Add any
  other ESM-only dependency to that pattern rather than `jest.mock`-ing it.
- pnpm is pinned by `packageManager` in `package.json`, and CI's
  `pnpm/action-setup` reads it, so don't add `version:` to the workflow. Older
  pnpm (≤9) rejects our `pnpm-workspace.yaml` (only `allowBuilds`, no
  `packages`) with "packages field missing or empty". To upgrade pnpm, bump
  `packageManager`, run `pnpm install`, and commit the lockfile with it.
- Keep `@nestjs/config` on `^4`. v12 is ESM-only and breaks Jest.
- `buildMessageEvent` casts Nest's `{ type, id, data, retry }` to the DOM
  `MessageEvent`, which has no `id`. In tests, read it with
  `(e as unknown as { id: number }).id`.
- Env files are `.env.dev.local` then `.env` (both gitignored). Never commit API keys.
- Coinbase public market data (`getPublicProduct`, `getProductCandles`) needs
  no API key. `COINBASE_API_KEY`/`COINBASE_API_SECRET` are optional.
- Exchange candles come back as `[time, low, high, open, close, volume]` tuples,
  newest first. `coinbase-api` types them as `any` and its doc comment lists only
  5 fields, so `CandleTuple` in `coinbase.exchange.sdk.service.ts` types them.
  `CBExchangeClient` has no `/time` call, so its startup check is `getProduct`.
- `api.exchange.coinbase.com/products/{id}/candles` is behind Cloudflare with
  `cache-control: public, max-age=300`. Without `start`/`end`, every poll hits
  the same cache entry and the newest candle can be up to 5 minutes old. So
  every poll sends `candleWindow()` (the last 5 buckets, `end` = now), which is
  a new cache key each time. Keep that window. README "Candle freshness" has
  the measurements.
- The cache headers alone don't tell you how fresh a response is: the price
  endpoint says `max-age=14400` + `HIT` but refreshes within seconds. For any
  new polled feed, measure freshness live (poll for a minute, compare to the
  wall clock) before trusting it.
- Right after a bucket rolls over, the newest candle can briefly go back to the
  previous bucket, carrying its final values. The stream passes it through
  (`distinctUntilChanged` sees a change). Clients must update rows by `start`
  and not assume `start` only increases.

- `contract.on()` resolves when `eth_subscribe` is sent, not confirmed. The
  SDK's `listen()` waits for `subscriptionsConfirmed()` so a snapshot read over
  HTTP can't be answered before the subscription is live. Keep that wait.
- With `ETHERS_HTTP_RPC_URL`, the HTTP provider uses `batchMaxCount: 1` (one
  method's failure can't fail unrelated batched calls), `staticNetwork` (no
  `eth_chainId` polling) and `HTTP_RPC_TIMEOUT_MS` (ethers' default is 5 min,
  which would stall a stream's `concatMap`). ethers retries 429 itself, but
  not 503 or network errors.
- Subscribed through a topic filter (`contract.filters.X(topic)`, as the V4
  `PoolManager` events are, by `PoolId`), ethers v6 passes the handler only
  the raw-log payload, not decoded args. Decode it with the contract's
  interface (`listenV4`), never by `args[i]` (failure-state.md #6: a `NaN`
  tick froze the event loop).
- V4: ETH is currency0 (native ETH is the zero address), so the V4 price is
  `sqrtPriceX96² / 2^192` scaled and a **higher tick is a higher ETH price**,
  the opposite of V3. A buy (USDC in) is `zeroForOne = false`.
- V4 mainnet charges a protocol fee: the ETH/USDC 0.05% pool's
  `slot0.protocolFee` is 125 pips each way, so swaps pay 625 pips. `Swap`
  logs don't carry `lpFee`/`protocolFee`; they come from the last `StateView`
  read (re-read on `ProtocolFeeUpdated`). A `ModifyLiquidity` with
  `liquidityDelta` 0 is a fee collection: ignore it.
- `EthersSdkService` opens its socket in `onModuleInit`, not the constructor
  (SonarJS `no-async-constructor`), so it may be shut down never having opened one.
- ethers v6 `WebSocketProvider` doesn't reconnect (its `onclose` is
  commented out). A dropped socket silently stops subscriptions, and pending
  requests never settle. `EthersSdkService` handles this. Don't swap it for a
  bare provider.
- Mainnet `Sync` on the USDC/WETH pair is sparse (3 in 90 s measured; several
  can land in one block, ordered by `logIndex`). That's why the stream starts
  with a `getReserves` snapshot.
- The pair's token0 is USDC (6 decimals) and token1 is WETH (18). Price math
  is bigint and rounds down to 6 decimals. Never use floats for reserves.
- V3: `sqrtPriceX96² / 2^192` is raw token1 per raw token0, so pricing WETH in
  USDC inverts it, and a **higher tick is a lower ETH price** (`TickRange`'s
  `priceLow` is at `tickUpper`). `swapExactInput(zeroForOne = true)` is USDC in.
- Mainnet V3 `Swap`s on the 0.05% pool are frequent (several per block), unlike
  V2 `Sync`. A `Swap` log has the new `sqrtPriceX96`, `tick` and `liquidity`,
  so no RPC read is needed per swap once ticks are cached.
- QuoterV2's `initializedTicksCrossed` counts differently from ours (it can
  be one higher, counting the starting tick). Compare amounts and
  `sqrtPriceX96After`, not tick counts.
- Gas is a fixed `SWAP_GAS_UNITS` (130k, no tick crossing). QuoterV2's
  pool-only `gasEstimate` was ~87–96k uncrossed and ~150–200k with 2–5 crossings.

## Env vars

| Var | Purpose |
| --- | --- |
| `PORT` | HTTP port (default 3000) |
| `COINBASE_PRODUCT_ID` | Price feed product (default `ETH-USDC`) |
| `COINBASE_API_BASE_URL` | Override Coinbase API URL (e2e: WireMock) |
| `COINBASE_API_KEY` / `COINBASE_API_SECRET` | Optional CDP API key for authenticated endpoints |
| `COINBASE_CANDLE_PRODUCT_ID` | Candle feed product (default `ETH-USD`) |
| `COINBASE_CANDLE_GRANULARITY` | Candle width in seconds: 60, 300, 900, 3600, 21600 or 86400 (default 60; anything else fails at boot) |
| `COINBASE_EXCHANGE_API_BASE_URL` | Override Coinbase Exchange API URL (e2e: WireMock) |
| `ETHERS_WS_RPC_URL` | Ethereum WebSocket RPC URL (default `wss://ethereum-rpc.publicnode.com`; e2e: anvil via TCP proxy). May contain a key, so only its host is logged |
| `ETHERS_PAIR_ADDRESS` | Uniswap V2 pair (default USDC/WETH `0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc`; must hold USDC/WETH or boot fails) |
| `ETHERS_HTTP_RPC_URL` | Optional HTTP JSON-RPC URL (same chain, checked at boot) for reads; subscriptions stay on the WebSocket. Only its host is logged. Chaos e2e: WireMock `/rpc` |
| `ETHERS_V4_POOL_MANAGER_ADDRESS` | Uniswap V4 `PoolManager` (default mainnet `0x000000000004444c5dc75cB358380D2e3dE08A90`; e2e: mock) |
| `ETHERS_V4_STATE_VIEW_ADDRESS` | Uniswap V4 `StateView` (default mainnet `0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227`; must read that `PoolManager` or boot fails) |
| `ETHERS_V4_POOL_FEE` / `ETHERS_V4_POOL_TICK_SPACING` / `ETHERS_V4_POOL_HOOKS` | V4 `PoolKey` (defaults `500` / `10` / zero address: the ETH/USDC 0.05% pool); its `PoolId` must be initialized, no dynamic fee, no swap hooks |
| `ETHERS_V3_POOL_ADDRESS` | Uniswap V3 pool (default USDC/WETH 0.05% `0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640`; must hold USDC/WETH or boot fails; fee and tick spacing are read from it) |

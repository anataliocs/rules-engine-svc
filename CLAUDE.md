# rules-engine-svc

NestJS 11 service that wraps third-party SDKs/APIs and streams their data to
clients as reactive, non-blocking RxJS streams over Server-Sent Events (SSE).
The first integration is Coinbase (ETH-USDC price feed).

## Commands

```shell
pnpm check          # lint → unit tests → build (stops at the first failure)
pnpm start:dev      # watch mode, http://127.0.0.1:3000
pnpm build          # nest build
pnpm lint           # eslint --fix
npx tsc --noEmit -p tsconfig.json   # typecheck src + test
pnpm test           # unit tests (src/**/*.spec.ts), fake timers, no network
pnpm test:e2e       # e2e (test/*.e2e-spec.ts) – Docker must be running
./scripts/coinbase/sse-curl.sh      # watch the SSE stream from a running app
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
src/<name>sdk/<name>SdkConfig.ts      # config interface (secrets optional, baseUrl override)
src/<name>sdk/<name>.sdk.service.ts   # SDK wrapper
src/<name>sdk/<name>Sdk.module.ts     # dynamic module: registerAsync({ imports, useFactory, inject })
src/<name>/dto/*.ts                   # DTOs emitted to clients
src/<name>/<name>.service.ts          # domain service: SDK → DTO → Observable
src/<name>/<name>.sse.controller.ts   # @Sse endpoints
src/<name>/<name>.module.ts           # imports <Name>SdkModule.registerAsync(...) from ConfigService
scripts/<name>/sse-curl.sh            # curl client
client/src/sse/<name>/<page>.html     # thin client page
client/src/sse/<name>/js/<page>.js    # page script using SSEConnect
client/src/sse/common/sseConnect.js   # shared EventSource wrapper (reference copy; don't fork)
client/util/utils.js                  # createLink<Name>(data) link builders
test/<name>.e2e-spec.ts               # e2e against WireMock
test/support/<name>-stubs.ts          # container start + stub helpers
test/__mocks__/wiremock/{mappings,__files}/  # recorded API responses
```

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
- DTOs are plain classes. Keep decimal values as strings (prices) to preserve precision.

**SSE controller** (`<name>.sse.controller.ts`)
- `@Controller('/<name>/sse')`, `@Sse('/<topic>')`, `export default` the class.
- Build each stream **once** (in the constructor) and return the same Observable from the handler:
  ```ts
  timer(0, POLL_INTERVAL_MS).pipe(
    mergeMap((n) => fetch(n).pipe(catchError(() => EMPTY))), // a failed poll is logged and skipped
    distinctUntilChanged((a, b) => a.data.x === b.data.x),    // never `distinct` (unbounded memory)
    shareReplay({ bufferSize: 1, refCount: true }),            // one poll for all clients
  );
  ```
- Use `timer(0, ms)` rather than `interval(ms).pipe(startWith(0))`. The latter
  emits tick 0 twice, which produces duplicate SSE `id`s.
- Without `catchError` on the inner Observable, one upstream error ends every client's stream.
- Export the poll interval constant so tests can derive their timeouts from it.

**Thin client**
- Plain HTML + ES modules, no build step. Pico CSS v2 from
  `cdn.jsdelivr.net/npm/@picocss/pico@2.0.6`.
- Keep the reference markup ids: `#connection-status`, `#progress-bar`, `#messages`, `#close-connection-button`.
- Page JS: `new SSEConnect(url, createLink<Name>)`. Put any extra UI in an
  additional `eventSource.eventSource.addEventListener('message', ...)` rather
  than changing `sseConnect.js`.
- Served by WebStorm's built-in server (ports 63342/63343). Those origins are
  in `enableCors` in `src/main.ts` (local dev only).

**curl script**: copy `scripts/coinbase/sse-curl.sh`, with `curl -vs -N -H "Accept: text/event-stream"`,
an overridable `SSE_URL`, and a trailing-slash endpoint URL.

## Testing

**Unit** (`src/**/*.spec.ts`): `Test.createTestingModule` with the SDK service
replaced by `{ provide: XSdkService, useValue: { method: jest.fn() } }`, plus
`jest.useFakeTimers()` and `jest.advanceTimersByTimeAsync()`. Cover mapping, dedupe,
skipped failures, and the shared poll.

**E2E** (`test/*.e2e-spec.ts`), no mocks. A real HTTP API is replaced by WireMock in Docker:
- `beforeAll` (120s timeout): `new WiremockContainer('wiremock/wiremock:3.13.2').withMappings(MOCKS_DIR).start()`,
  then `waitUntilReady()`. Set `process.env.<NAME>_API_BASE_URL = wiremock.rpcUrl`.
- `beforeEach`: boot the full `AppModule` (`createNestApplication()` + `init()`).
- `afterEach`: `app.close()`, then `wiremock.reset()`, which removes runtime stubs and clears the request journal.
- `afterAll`: delete the env var, then `wiremock.stop()`.
- Any spec that boots `AppModule` must start WireMock, because every SDK calls out in `onModuleInit`.
- Fixtures in `test/__mocks__/wiremock` are recorded from the real API
  (`mapping-*.json` with a `bodyFileName` pointing to `__files/body-*.json`).
- Per-test behavior: POST priority-1 stubs to `wiremock.getMappingUrl()`
  (`addStubs`). Ordered responses use WireMock scenarios (`pollSequence`).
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
- Coinbase public market data (`getPublicProduct`) needs no API key.
  `COINBASE_API_KEY`/`COINBASE_API_SECRET` are optional.

## Env vars

| Var | Purpose |
| --- | --- |
| `PORT` | HTTP port (default 3000) |
| `COINBASE_PRODUCT_ID` | Price feed product (default `ETH-USDC`) |
| `COINBASE_API_BASE_URL` | Override Coinbase API URL (e2e: WireMock) |
| `COINBASE_API_KEY` / `COINBASE_API_SECRET` | Optional CDP API key for authenticated endpoints |

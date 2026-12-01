# rules-engine-svc

A NestJS 11 service that polls Coinbase market data, subscribes to on-chain
Uniswap events, and pushes both to clients as reactive, non-blocking [RxJS](https://rxjs.dev) streams over
[Server-Sent Events (SSE)](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events).

| Feed | SSE endpoint | Upstream | Emits when |
| --- | --- | --- | --- |
| ETH-USDC price | `GET /coinbase/sse/eth-usdc-price/` | Advanced Trade API: `GET api.coinbase.com/api/v3/brokerage/market/products/{id}` | the price changes |
| ETH-USD 1-minute OHLCV candles | `GET /coinbase/sse/eth-usd-candles/` | Exchange API: `GET api.exchange.coinbase.com/products/{id}/candles` | any OHLCV value of the newest candle changes |
| ETH/USDC on-chain spot price | `GET /ethers/sse/eth-usdc-price/` | Ethereum WebSocket JSON-RPC: the Uniswap V2 USDC/WETH pair's `Sync` events (`eth_subscribe`) | the pool's reserve ratio changes on chain (pushed, not polled) |
| ETH/USDC Uniswap V3 spot price, liquidity range and execution quotes | `GET /ethers/sse/uniswap-v3/eth-usdc-price/` | Ethereum WebSocket JSON-RPC: the Uniswap V3 USDC/WETH 0.05% pool's `slot0()`, ticks and `Swap`/`Mint`/`Burn` events | the pool's price, in-range liquidity or liquidity range changes on chain (pushed) |
| ETH/USDC Uniswap V4 spot price, fees, liquidity range and execution quotes | `GET /ethers/sse/uniswap-v4/eth-usdc-price/` | Ethereum WebSocket JSON-RPC: the singleton `PoolManager`'s `Swap`/`ModifyLiquidity`/`ProtocolFeeUpdated` events filtered by the native-ETH/USDC 0.05% pool's `PoolId`, and the `StateView` lens (`getSlot0`, `getLiquidity`, ticks) | the pool's price, in-range liquidity, liquidity range or fees change on chain (pushed) |

The Coinbase endpoints are public market data, so no Coinbase account or API
key is needed. The on-chain feed defaults to a public, keyless WebSocket RPC
node (`wss://ethereum-rpc.publicnode.com`).

## Quick start

Requires Node.js ≥ 22.22 and pnpm 12 (pinned by `packageManager` in
`package.json`). Docker is needed only for the e2e tests.

```shell
pnpm install
pnpm start:dev                          # http://127.0.0.1:3000
./scripts/coinbase/sse-curl.sh          # stream ETH-USDC prices in the terminal
./scripts/coinbase/sse-candles-curl.sh  # stream ETH-USD candles in the terminal
./scripts/ethers/sse-curl.sh            # stream the on-chain ETH/USDC spot price
./scripts/ethers/sse-uniswap-v3-curl.sh # stream the Uniswap V3 price, range and quotes
./scripts/ethers/sse-uniswap-v4-curl.sh # stream the Uniswap V4 price, fees, range and quotes
```

Example events:

```text
id: 0
data: {"productId":"ETH-USDC","baseCurrency":"ETH","quoteCurrency":"USDC","price":"1647.13","priceChangePercent24h":"0.4966","timestamp":"2026-11-30T01:36:19.883Z"}

id: 0
data: {"productId":"ETH-USD","granularity":60,"start":"2026-11-30T02:47:00.000Z","open":1669.05,"high":1669.97,"low":1668.78,"close":1669.05,"volume":7.86674716}

id: 1
data: {"pair":"0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc","baseToken":"WETH","quoteToken":"USDC","price":"1660.749526","reserve0":"8289433200970","reserve1":"4991380739688467948401","source":"Sync","blockNumber":26531655,"transactionHash":"0x5549…271d","logIndex":271,"timestamp":"2026-12-01T00:22:52.592Z"}
```

### Thin clients

Plain HTML plus ES modules, with no build step. Open these from WebStorm
(right-click → **Open in Browser**), which serves them on port 63342. That
origin is allowed by CORS in `src/main.ts`.

- `client/src/sse/coinbase/coinbase-cex-advanced-trade-api-eth-usdc-price.html`: Coinbase CEX live price (Advanced Trade API) with the 24h change.
- `client/src/sse/coinbase/coinbase-cex-exchange-api-eth-usd-candles.html`: Coinbase CEX candles (Exchange API), the current candle's OHLCV
  and a table of recent candles. The table updates the forming candle in place.
- `client/src/sse/ethers/uniswap-v2-dex-onchain-ethers-eth-usdc-spot-price.html`: the Uniswap V2 DEX on-chain spot price with
  its block, its source (snapshot or `Sync` event), the pool's reserves, and
  Etherscan links.
- `client/src/sse/ethers/uniswap-v3-dex-onchain-ethers-eth-usdc-spot-price.html`: the Uniswap V3 DEX exact mid price,
  `sqrtPriceX96`, tick and in-range liquidity, the mid price placed inside its
  liquidity range and tick-spacing bucket, and an execution table per ticket
  size (Δ from spot, LP fee, price impact, all-in price and what leaves the wallet).
- `client/src/sse/ethers/uniswap-v4-dex-onchain-ethers-eth-usdc-spot-price.html`: the same for the Uniswap V4 DEX pool,
  plus its identity (`PoolManager`, `StateView`, `PoolKey`, `PoolId`), its fees per direction (LP, protocol, total)
  and a protocol fee column in the execution table.

Each page uses the shared `client/src/sse/common/sseConnect.js` `EventSource`
wrapper, and the browser reconnects on its own if the server restarts.

## How it works

```mermaid
flowchart LR
    subgraph app["rules-engine-svc"]
        direction LR
        sdkA["CoinbaseSdkService<br/>(CBAdvancedTradeClient)"]
        sdkE["CoinbaseExchangeSdkService<br/>(CBExchangeClient)"]
        svc["CoinbaseService<br/>SDK response → DTO"]
        ctl["CoinbaseSseController<br/>one shared stream per topic"]
        sdkW["EthersSdkService<br/>(WebSocketProvider + V2 pair, V3 pool,<br/>V4 PoolManager + StateView Contracts)"]
        esvc["EthersService<br/>reserves / slot0 / StateView → spot price + quotes"]
        ectl["EthersSseController<br/>one shared push stream"]
        sdkA --> svc
        sdkE --> svc
        svc --> ctl
        sdkW --> esvc --> ectl
    end
    cbA["api.coinbase.com"] --> sdkA
    cbE["api.exchange.coinbase.com"] --> sdkE
    eth["Ethereum node (wss)<br/>Uniswap V2 Sync, V3 Swap/Mint/Burn,<br/>V4 PoolManager Swap/ModifyLiquidity by PoolId"] -- "eth_subscribe logs" --> sdkW
    ctl -- "text/event-stream" --> curl["curl scripts"]
    ctl -- "text/event-stream" --> html["HTML thin clients"]
    ectl -- "text/event-stream" --> curl
    ectl -- "text/event-stream" --> html
```

Each upstream follows the same layers:

1. **SDK module** (`src/coinbasesdk/`, `src/coinbaseexchangesdk/`): a dynamic
   module wrapping one [`coinbase-api`](https://github.com/tiagosiebler/coinbase-api)
   client, configured from env. It makes one call at startup to check the
   connection, so the app fails fast if Coinbase is unreachable.
2. **Domain service** (`src/coinbase/coinbase.service.ts`): maps SDK responses
   to the `TokenPrice` and `Candle` DTOs, wrapped as `Observable<MessageEvent>`s.
3. **SSE controller** (`src/coinbase/coinbase.sse.controller.ts`): builds each
   stream once with `sharedPollingSseStream` (`src/common/sse-utils.ts`):

   ```ts
   timer(0, 5000).pipe(
     mergeMap((n) => fetch(n).pipe(catchError(() => EMPTY))), // a failed poll is skipped, not fatal
     distinctUntilChanged(key),                                 // emit only on change
     shareReplay({ bufferSize: 1, refCount: true }),            // one poll for every client
   );
   ```

   The tick count is the SSE event `id`. However many clients connect, Coinbase
   sees one request per 5 seconds per feed. A client that connects mid-stream
   gets the latest event immediately. Polling stops when the last client
   disconnects.

### On-chain spot price: a push stream

The ethers feed has no polling. It follows the same layers:

1. **SDK module** (`src/etherssdk/`): an ethers v6 `WebSocketProvider` plus a
   `Contract` for the pair (`token0`, `token1`, `getReserves`, `Sync`). ethers
   v6 never reconnects a dropped WebSocket, so the service watches the socket.
   On close it reports the disconnect and reconnects with exponential backoff
   (1 s doubling, up to 30 s). Calls made while disconnected fail fast.
2. **Domain service** (`src/ethers/ethers.service.ts`): checks at startup that
   the pair really holds USDC/WETH. On subscribe, it subscribes to `Sync` first
   and then reads a `getReserves` snapshot pinned to the latest block. So a
   client gets a price immediately: mainnet `Sync`s can be a minute apart, and
   none can slip in between the two. After that, each `Sync` log becomes a
   `SpotPrice`. Anything at or before the last emitted (block, log index) is
   dropped, so a slow snapshot can't roll the price back.
   `price = (reserve0 / 10^6) / (reserve1 / 10^18)` is computed in bigint and
   rounded down to 6 decimals. It is the pool's mid-market price, before the
   0.3% swap fee.
   Each event also carries **execution quotes** (`src/ethers/execution-quotes.ts`)
   for ticket sizes of $10, $100, $200, $500 and $1000, as a buy (USDC in) and a
   sell (the WETH worth the ticket at mid). Each quote uses Uniswap V2's
   `getAmountOut`: `out = in·997·rOut / (rIn·1000 + in·997)`. That is the constant
   product after the 0.3% LP fee, rounded down like the router. Every quote has
   the average fill price, its slippage vs mid in bps, and an all-in price that
   also pays the estimated gas: `eth_gasPrice × 130,000 gas`, priced in USDC
   at mid. The gas price is read once per block, asynchronously, in a
   `concatMap`, so updates keep their on-chain order. If a read fails, the
   last known price is used. The quotes themselves are in-memory bigint math.
3. **SSE controller** (`src/ethers/ethers.sse.controller.ts`): builds the
   stream once with `sharedEventSseStream`. `retry` with backoff resubscribes
   after a disconnect, and the fresh snapshot fills the gap. Then come
   `distinctUntilChanged(reserve0/reserve1)` (a liquidity change moves the quotes even at the same price) and
   `shareReplay({ bufferSize: 1, refCount: true })`, which give one
   `eth_subscribe` for all clients, removed when the last one leaves.

### Uniswap V3: concentrated liquidity, simulated tick by tick

`GET /ethers/sse/uniswap-v3/eth-usdc-price/` uses the same layers, the same
WebSocket and the same `EthersService`, against the USDC/WETH 0.05% pool
(`ETHERS_V3_POOL_ADDRESS`):

1. **SDK** (`src/etherssdk/ethers.sdk.service.ts`): a second `Contract` for
   the pool: `slot0()`, `liquidity()`, `fee()`, `tickSpacing()`,
   `tickBitmap(word)`, `ticks(tick)`, and `onSwap` / `onLiquidityChange`
   (`Mint` + `Burn`). Listeners for both pools share one registry, which is
   dropped when the socket closes, like `Sync`.
2. **Domain service**: checks at startup that the pool holds USDC/WETH and
   reads its fee tier and tick spacing. On subscribe it registers `Swap`,
   `Mint` and `Burn` first, then hydrates from `slot0()` + `liquidity()` pinned
   to the latest block. Each `Swap` log carries the new `sqrtPriceX96`, `tick`
   and in-range `liquidity`. A `Mint` or `Burn` can change initialized ticks
   and the in-range liquidity without a `Swap`, so it drops the tick cache and
   re-reads `slot0()` at its block. Each event has:
   - `price`: the exact mid, `2^192 / sqrtPriceX96² · 10^(18−6)` in bigint,
     rounded down to 6 decimals;
   - `tickRange`: the tick-spacing bucket holding the price, and
     `liquidityRange`: the nearest initialized ticks around it, where `L` is
     constant. Both carry their ticks and the prices at their ends;
   - execution quotes per ticket size. `src/ethers/uniswap-v3-math.ts` ports
     `TickMath`, `SqrtPriceMath`, `SwapMath` and the pool's swap loop
     (including the word-by-word bitmap walk) to bigint, so a quote crosses
     ticks exactly as the contract would. The unit tests check it against
     mainnet QuoterV2 outputs recorded at one block, to the wei
     (`src/ethers/__fixtures__/`).

   Tick state is loaded on demand: the bitmap words around the price in
   parallel, then any word or tick a quote reports missing (`MissingTickData`),
   pinned to the update's block and cached until the next `Mint`/`Burn`.
3. **SSE controller**: `sharedEventSseStream` keyed on `sqrtPriceX96`,
   `liquidity` and the liquidity range ticks.

### Uniswap V4: one PoolManager, pools by PoolId

`GET /ethers/sse/uniswap-v4/eth-usdc-price/` uses the same layers and
WebSocket again, but V4 has no per-pool contract: every pool lives in the
singleton `PoolManager` (`0x000000000004444c5dc75cB358380D2e3dE08A90`),
identified by `PoolId = keccak256(abi.encode(poolKey))` over its five-field
`PoolKey`:

| `PoolKey` field | Default | Env |
| --- | --- | --- |
| `currency0` | `0x0000…0000`: native ETH (18 decimals), sorted first | fixed |
| `currency1` | `0xA0b8…eB48`: USDC (6 decimals) | fixed |
| `fee` | `500` (0.05%, in hundredths of a bip) | `ETHERS_V4_POOL_FEE` |
| `tickSpacing` | `10` | `ETHERS_V4_POOL_TICK_SPACING` |
| `hooks` | `0x0000…0000` (no hooks) | `ETHERS_V4_POOL_HOOKS` |

The default key gives `PoolId`
`0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27`.

1. **SDK**: a `PoolManager` `Contract` for events only. `onV4Swap` /
   `onV4PoolChange` subscribe with a topic filter on the `PoolId` (the first
   indexed topic of `Swap`, `ModifyLiquidity` and `ProtocolFeeUpdated`), so
   the node only sends this pool's logs. Through a topic filter ethers hands
   the handler a raw log, so the SDK decodes it with the `PoolManager` ABI
   itself. The `PoolManager` keeps state in internal mappings (read on chain
   with `extsload`), so reads go through the `StateView` lens
   (`0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227`): `getSlot0(poolId)`
   (`sqrtPriceX96`, `tick`, `protocolFee`, `lpFee`), `getLiquidity`,
   `getTickBitmap`, `getTickLiquidity`.
2. **Domain service**: at startup it refuses a `PoolKey` that is not
   ETH/USDC, a `StateView` reading another `PoolManager`, an uninitialized
   `PoolId` (e.g. a wrong fee / tick spacing), and pools it can't quote
   exactly: a dynamic fee (`0x800000`: the hook can change `lpFee` with no
   event) or a hook with swap permissions (`beforeSwap`, `afterSwap`, or
   their return-delta flags, read from the low 14 bits of the hook address).
   On subscribe it registers the events first, then hydrates from
   `StateView` at the latest block. A `Swap` log carries `sqrtPriceX96`,
   `tick` and `liquidity`; the fees come from the last `StateView` read. A
   `ModifyLiquidity` with a non-zero `liquidityDelta` drops the tick cache and
   re-reads `StateView` at its block (a zero delta only collects fees and is
   ignored); a `ProtocolFeeUpdated` re-reads it too. ETH is currency0 here,
   so the price is `sqrtPriceX96² / 2^192 · 10^(18−6)` and, unlike V3, a
   **higher tick is a higher ETH price**.
3. **Fees**: a V4 swap pays `lpFee` plus a per-direction protocol fee
   (`slot0.protocolFee` packs two 12-bit fees: `zeroForOne` in the low bits),
   combined as `protocolFee + lpFee − protocolFee·lpFee/10⁶`. On mainnet the
   0.05% pool has a 125-pip protocol fee each way, so swaps pay 0.0625%.
   Each event has `lpFeePips`, `protocolFeePips` and `swapFeePips` per
   direction (`buy` = USDC → ETH, `sell` = ETH → USDC), and each quote splits
   its fee into `lpFee` and `protocolFee`.
4. **Math** (`src/ethers/uniswap-v4-math.ts`): `PoolId`, hook permissions,
   the fee formula, and V4's `SwapMath.computeSwapStep` and `Pool.swap`
   loop (reusing V3's `TickMath`, `SqrtPriceMath` and bitmap walk). V4 differs
   from V3 in how a step that runs out of input splits it into amount and fee,
   and in carving the protocol's share out of each step's fee. The unit tests
   match mainnet V4Quoter to the wei, crossing up to 16 initialized ticks with
   the protocol fee on.

All three feeds' quotes come from one builder (`buildExecutionQuotes` in
`src/ethers/execution-quotes.ts`), which splits each quote into how it
differs from spot: `spotDelta` (exec − spot), `lpFee`, `priceImpactBps`
(the curve alone: net-of-fee input vs spot), `slippageBps` (fee + impact),
`allInPrice`/`allInSlippageBps` (with gas), and `allInAmount` (what a buy
costs in total, or what a sell nets). Gas is `eth_gasPrice × 130,000`, a
no-tick-crossing estimate: each crossed initialized tick costs more gas, and
quotes report `ticksCrossed`.

The pattern follows
[nestjs-typeorm-full-example](https://github.com/anataliocs/nestjs-typeorm-full-example)
and the article
[SSE, GraphQL and Ethereum with NestJS and a thin client](https://hellalabs.dev/sse-graphql-ethereum-nestjs-thinclient/).
[`CLAUDE.md`](./CLAUDE.md) records the conventions for adding a feed.

## Candle freshness: why the candle feed sends `start`/`end`

The Exchange API's candles endpoint is behind Cloudflare and returns
`cache-control: public, max-age=300`. A request without `start`/`end`:

```text
GET /products/ETH-USD/candles?granularity=60
```

always has the same URL, so every client in the world shares one cached
response for up to **5 minutes**. When we polled it every 5 seconds, every
response was a cache hit (`cf-cache-status: HIT`) with the same newest candle.

| Time (UTC) | Newest candle | Lag | Cache |
| --- | --- | --- | --- |
| 02:39:45 | 02:39 | 0.8 min | HIT, age 7 s |
| 02:40:06 | 02:39 | 1.1 min | HIT, age 27 s |
| 02:40:26 | 02:39 | 1.4 min | HIT, age 48 s |
| 02:40:47 | 02:39 | 1.8 min | HIT, age 68 s |

Polling faster than the cache refreshes makes no difference. Once the cached
copy ages out, the feed is at most 5 minutes behind the market.

So each poll asks for a window covering only the last 5 buckets (`candleWindow()`
in `src/coinbase/coinbase.service.ts`):

```text
GET /products/ETH-USD/candles?granularity=60&start=2026-11-30T02:41:00.000Z&end=2026-11-30T02:45:46.500Z
```

- **Fresh data.** `end` is the current time, so every poll has a URL nobody has
  requested before. Cloudflare forwards it to Coinbase's origin
  (`cf-cache-status: MISS`), and the forming candle updates live.
- **Smaller responses.** 5 candles instead of the ~350 the endpoint returns by
  default. The feed emits only the newest one.
- **`start` is aligned** to a bucket boundary, and the window reaches 4 buckets
  back. A new minute's candle appears a few seconds after the minute starts, so
  the window must include the previous bucket.

The cost is that every poll reaches Coinbase's origin instead of the CDN: one
request every 5 seconds per product for the whole server, because the stream is
shared. That is far below Coinbase's public rate limit.

**A quirk you'll see:** right after a bucket rolls over, Coinbase can briefly
report the previous bucket as newest again, carrying its final values. The
stream passes that through, since those are the closed candle's final OHLCV. The
candle page updates the table row for that bucket and keeps the headline on the
newest bucket.

**The cache headers alone don't tell you how fresh a response is.** The
price endpoint (`api.coinbase.com/.../market/products/ETH-USDC`) sends an even
longer `max-age=14400` and reports `cf-cache-status: HIT`, yet in 8 polls 2.5 s
apart its price changed about every 3 seconds. Its edge copy evidently refreshes
within seconds, so the price feed needs no window. When you add a feed, measure
it: poll for a minute and compare the newest data to the wall clock.

## Configuration

Set in the environment, or in `.env.dev.local` / `.env` (both gitignored).

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `COINBASE_PRODUCT_ID` | `ETH-USDC` | Price feed product |
| `COINBASE_CANDLE_PRODUCT_ID` | `ETH-USD` | Candle feed product |
| `COINBASE_CANDLE_GRANULARITY` | `60` | Candle width in seconds: `60`, `300`, `900`, `3600`, `21600` or `86400`. Any other value stops the app at startup |
| `COINBASE_API_BASE_URL` | `https://api.coinbase.com` | Advanced Trade API URL (the e2e tests point it at WireMock) |
| `COINBASE_EXCHANGE_API_BASE_URL` | `https://api.exchange.coinbase.com` | Exchange API URL (the e2e tests point it at WireMock) |
| `COINBASE_API_KEY` / `COINBASE_API_SECRET` | unset | Optional CDP API key. Only authenticated Advanced Trade endpoints need it, and the current feeds don't use them |
| `ETHERS_WS_RPC_URL` | `wss://ethereum-rpc.publicnode.com` | Ethereum mainnet WebSocket JSON-RPC URL (`ws://`/`wss://`). It may embed a provider key; only its host is logged. The e2e tests point it at anvil |
| `ETHERS_PAIR_ADDRESS` | `0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc` | Uniswap V2 pair to watch. It must hold USDC (token0) and WETH (token1), or the app stops at startup |
| `ETHERS_HTTP_RPC_URL` | (unset) | Optional HTTP JSON-RPC URL on the same chain. When set, reads (`eth_call`, `eth_blockNumber`, `eth_gasPrice`) go over HTTP: one request per call, a 10 s timeout, the chain id checked at boot. Subscriptions stay on the WebSocket. Only its host is logged. The chaos e2e tests point it at WireMock |
| `ETHERS_V3_POOL_ADDRESS` | `0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640` | Uniswap V3 pool to watch (default: USDC/WETH 0.05%). It must hold USDC (token0) and WETH (token1), or the app stops at startup. Its fee tier and tick spacing are read from the pool |
| `ETHERS_V4_POOL_MANAGER_ADDRESS` | `0x000000000004444c5dc75cB358380D2e3dE08A90` | Uniswap V4 singleton `PoolManager` whose events are watched. The e2e tests point it at a mock |
| `ETHERS_V4_STATE_VIEW_ADDRESS` | `0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227` | Uniswap V4 `StateView` lens for reads. It must read the `PoolManager` above, or the app stops at startup |
| `ETHERS_V4_POOL_FEE` | `500` | V4 `PoolKey.fee` (hundredths of a bip). A dynamic fee (`0x800000`) stops the app at startup |
| `ETHERS_V4_POOL_TICK_SPACING` | `10` | V4 `PoolKey.tickSpacing` |
| `ETHERS_V4_POOL_HOOKS` | `0x0000000000000000000000000000000000000000` | V4 `PoolKey.hooks`. A hook with swap permissions stops the app at startup. The `PoolKey`'s `PoolId` must be initialized |

The endpoint paths contain `eth-usdc`/`eth-usd`, but they serve whichever
product is configured.

## Development

| Command | What it does |
| --- | --- |
| `pnpm check` | lint, then unit tests, then build. Stops at the first failure |
| `pnpm start:dev` | run in watch mode |
| `pnpm lint` | ESLint with `--fix` |
| `npx tsc --noEmit -p tsconfig.json` | typecheck `src/` **and** `test/` (`nest build` only checks `src/`) |
| `pnpm test` | unit tests |
| `pnpm test:e2e` | e2e tests (Docker must be running) |

### Tests

- **Unit** (`src/**/*.spec.ts`): the controller and service with the SDKs
  stubbed, using Jest fake timers. They cover DTO mapping, change detection,
  skipped failures, the shared poll, config, and the candle window.
- **E2E** (`test/*.e2e-spec.ts`): the full `AppModule` against a real HTTP
  server. A [WireMock](https://wiremock.org) container, started with
  [`@hellaweb3/wiremock-testcontainers-nodejs`](https://hellalabs.dev/wiremock-testcontainers-nodejs/),
  stands in for both Coinbase APIs:
  - Recorded Coinbase responses live in `test/__mocks__/wiremock/`.
  - Tests add higher-priority stubs at runtime (WireMock scenarios for ordered
    responses) to simulate price changes, a forming candle, 503s and empty
    responses.
  - They verify the app's upstream calls through WireMock's request journal.
  - They read real `text/event-stream` frames over HTTP.

  WireMock can't serve WebSocket subscriptions, so for the on-chain feed an
  [anvil](https://getfoundry.sh/anvil/) node, started with
  [`@hellaweb3/foundryanvil-testcontainers-nodejs`](https://hellalabs.dev/foundryanvil-testcontainers-nodejs/),
  stands in for the RPC node:
  - The tests deploy `test/contracts/MockUniswapV2Pair.sol` (the real pair's
    `token0`/`token1`/`getReserves`/`Sync` surface) with recorded mainnet
    reserves, and `test/contracts/MockUniswapV3Pool.sol` (the real pool's
    `slot0`/`liquidity`/`tickBitmap`/`ticks` and `Swap`/`Mint`/`Burn`) with the
    recorded mainnet price state and initialized ticks. The V3 e2e test checks
    the $10 buy against mainnet QuoterV2's answer at that block.
  - For V4, `test/contracts/MockUniswapV4PoolManager.sol` holds pools by
    `PoolId` and emits the real `Swap`/`ModifyLiquidity`/`ProtocolFeeUpdated`
    signatures, and `MockUniswapV4StateView.sol` reads it with the real lens's
    signatures. The default pool is initialized at the recorded mainnet state;
    the V4 e2e test also swaps another pool in the same `PoolManager` to check
    that the `PoolId` filter keeps its logs out, and checks the $10 buy against
    mainnet V4Quoter.
  - Each `setReserves` transaction mines a real `Sync` log to the app's
    `eth_subscribe`.
  - A local TCP proxy (`test/support/tcp-proxy.ts`) cuts the WebSocket to test
    reconnects.
  - Every spec that boots `AppModule` starts anvil too.
  - The compiled artifacts are committed. After changing a contract, run
    `./scripts/ethers/build-mock-pair.sh` (needs Foundry).

  **Chaos tests** (`test/ethers-chaos.e2e-spec.ts`) put fault-injecting
  proxies in front of anvil, all on one Docker network, following
  [On-chain chaos engineering with WireMock and anvil](https://hellalabs.dev/on-chain-chaos-engineering-ethereum-wiremock-anvil/):

  ```text
                  ┌──HTTP reads──▶ WireMock /rpc ──proxy──┐
    app (Nest) ───┤                                       ├──▶ anvil:8545
                  └──WebSocket───▶ Toxiproxy :8666 ──tcp──┘
  ```

  WireMock proxies HTTP only, so the app's reads go through it
  (`ETHERS_HTTP_RPC_URL`) and Toxiproxy carries the WebSocket. Every response
  is real anvil data until a test injects a fault for one JSON-RPC method or
  contract function (matched by its `eth_call` selector), or a toxic on the
  live socket:

  | Fault | Injected by | Expected behavior |
  | --- | --- | --- |
  | HTTP 503 on `eth_gasPrice` | WireMock `status: 503` | the update is pushed with the last known gas price; one attempt, no retry |
  | Connection reset mid-response on the `getReserves` snapshot | WireMock `CONNECTION_RESET_BY_PEER`, `MALFORMED_RESPONSE_CHUNK` (once) | the stream retries with backoff and recovers |
  | Empty response / truncated JSON on V3 tick reads after a `Mint` | WireMock `EMPTY_RESPONSE`, a cut-off JSON body | that update is skipped; the stream keeps going |
  | 1.5 s latency on `eth_blockNumber` | WireMock `fixedDelayMilliseconds` on the proxied response | pushed `Sync`s aren't held up; the late snapshot can't roll the price back |
  | 429 that clears after one retry on `getReserves` | WireMock scenario (`Started` → `recovered`) | ethers retries it; one snapshot, no stream-level retry |
  | WebSocket cut mid-frame / reset while a `Sync` is in flight | Toxiproxy `limit_data`, `reset_peer` | the SDK reconnects; a fresh snapshot fills the gap |
  | 1.5 s latency on the WebSocket | Toxiproxy `latency` | events arrive late, in order, with no reconnect |

  [`failure-state.md`](./failure-state.md) records the bugs the e2e suite found
  and how they were fixed.

### CI

`.github/workflows/ci.yml` runs install (`--frozen-lockfile`), lint, unit
tests, e2e tests and build on every push and pull request. The pnpm version
comes from `packageManager` in `package.json`. To upgrade pnpm, bump that field,
run `pnpm install`, and commit the lockfile in the same commit.

## Project layout

```text
src/
  sdk/sdk.common.ts                 SdkServiceBase lifecycle and status (shared)
  common/message-utils.ts           buildMessageEvent: DTO → SSE MessageEvent
  common/sse-utils.ts               sharedPollingSseStream, sharedEventSseStream
  coinbasesdk/                      Advanced Trade API client module
  coinbaseexchangesdk/              Exchange API client module (CandleTuple, CandleWindow)
  coinbase/                         domain service, SSE controller, DTOs, module
  etherssdk/                        ethers WebSocket provider + Uniswap V2 pair + V3 pool + V4 PoolManager/StateView (reconnects)
  ethers/                           spot price domain service, SSE controller, DTOs, module,
                                    execution-quotes.ts (shared quote builder, V2 math),
                                    uniswap-v3-math.ts (TickMath, SqrtPriceMath, SwapMath, swap loop),
                                    uniswap-v4-math.ts (PoolId, hooks, fees, V4 SwapMath and swap loop)
client/
  src/sse/common/sseConnect.js      shared EventSource wrapper
  src/sse/coinbase/                 thin client pages and their scripts
  src/sse/ethers/                   on-chain V2, V3 and V4 pages and their scripts
  util/utils.js                     per-feed link builders
scripts/coinbase/                   curl SSE clients
scripts/ethers/                     curl SSE clients, mock pair/pool build script
test/
  coinbase.e2e-spec.ts              price feed e2e
  coinbase-candles.e2e-spec.ts      candle feed e2e
  ethers.e2e-spec.ts                on-chain V2 spot price e2e (anvil)
  ethers-v3.e2e-spec.ts             on-chain V3 price, range and quotes e2e (anvil)
  ethers-v4.e2e-spec.ts             on-chain V4 price, fees, range and quotes e2e (anvil, mock PoolManager + StateView)
  ethers-chaos.e2e-spec.ts          RPC fault injection: WireMock (HTTP) + Toxiproxy (WebSocket) in front of anvil
  support/                          WireMock + stub helpers, anvil + mock pair helpers, TCP proxy, SSE frame reader,
                                    rpc-faults.ts (WireMock JSON-RPC faults), ws-faults.ts (Toxiproxy toxics)
  contracts/                        MockUniswapV2Pair.sol, MockUniswapV3Pool.sol,
                                    MockUniswapV4PoolManager.sol, MockUniswapV4StateView.sol
  artifacts/                        their compiled ABI + bytecode
  __mocks__/wiremock/               recorded Coinbase responses
```

## License

UNLICENSED, private.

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
| ETH/USDC trade volume per source: the weights for a volume-weighted average price (VWAP) | `GET /vwap/sse/{source}/eth-usdc-volume/`, `{source}` = `coinbase`, `uniswap-v2`, `uniswap-v3` or `uniswap-v4` | Coinbase: the Advanced Trade API's ETH-USDC one-minute candles. Uniswap: the pools' `Swap` logs, and their liquidity events | a trade happens (Uniswap: each `Swap`; Coinbase: a candle's volume grew between 5 s polls), or liquidity changes (volume 0) |
| Rolling ETH/USDC VWAP: one composite price across every source, over the last 5 minutes | `GET /vwap/sse/eth-usdc-vwap/` | The four volume streams above | a volume tick arrives from any source (appended to it), or a trade leaves the window |
| The rolling VWAP and the volume streams, over WebSocket | `ws://127.0.0.1:3000/vwap/ws`: subscribe to topics `vwap`, `volume/{source}` | The same streams as the two rows above | as over SSE |

The four price feeds (Coinbase and Uniswap V2, V3 and V4) all price
**ETH/USDC** and all emit one shape, `PriceUpdate` (see
[One price shape for every source](#one-price-shape-for-every-source)), so
they can be merged into one stream. The candle feed is separate: it streams
OHLCV `Candle`s, not prices. The `vwap` module streams the volume traded on
each of the four sources (see [VWAP: trade volume per
source](#vwap-trade-volume-per-source)), and weighs them into one rolling
composite price (see [Rolling VWAP: one composite
price](#rolling-vwap-one-composite-price)).

The Coinbase endpoints are public market data, so no Coinbase account or API
key is needed. The on-chain feed defaults to a public, keyless WebSocket RPC
node (`wss://ethereum-rpc.publicnode.com`).

## Quick start

Requires Node.js ≥ 22.22 and pnpm 10 (pinned by `packageManager` in
`package.json`).

The app runs in one of two modes:

| Mode | Command | Upstreams |
| --- | --- | --- |
| **Local** | `pnpm start:local` | Local stand-ins for Coinbase and an Ethereum node, started with the app. No network or keys needed, synthetic prices. See [Local mode](#local-mode-no-network-needed) |
| **Live** | `pnpm start:dev` | The real Coinbase APIs and Ethereum mainnet (a public WebSocket RPC node by default) |

Both serve the API on http://127.0.0.1:3000 in watch mode, with the same
endpoints and event shapes.

```shell
pnpm install
pnpm start:local                        # or: pnpm start:dev for live data
# then, in another terminal:
./scripts/coinbase/sse-curl.sh          # stream ETH-USDC prices in the terminal
./scripts/coinbase/sse-candles-curl.sh  # stream ETH-USD candles in the terminal
./scripts/ethers/sse-curl.sh            # stream the on-chain ETH/USDC spot price
./scripts/ethers/sse-uniswap-v3-curl.sh # stream the Uniswap V3 price, range and quotes
./scripts/ethers/sse-uniswap-v4-curl.sh # stream the Uniswap V4 price, fees, range and quotes
./scripts/vwap/sse-volume-curl.sh uniswap-v3 # stream a source's trade volume (coinbase, uniswap-v2/v3/v4)
./scripts/vwap/sse-vwap-curl.sh         # stream the rolling VWAP across every source
./scripts/vwap/ws-client.mjs vwap volume/uniswap-v3 # the same over WebSocket (Node.js, no curl)
```

Example events:

```text
id: 0
data: {"source":"coinbase","pair":"ETH/USDC","baseToken":"ETH","quoteToken":"USDC","price":"1647.13","timestamp":"2026-11-30T01:36:19.883Z","blockNumber":null,"detail":{"productId":"ETH-USDC","baseCurrency":"ETH","quoteCurrency":"USDC","price":"1647.13","priceChangePercent24h":"0.4966","timestamp":"2026-11-30T01:36:19.883Z"}}

id: 0
data: {"productId":"ETH-USD","granularity":60,"start":"2026-11-30T02:47:00.000Z","open":1669.05,"high":1669.97,"low":1668.78,"close":1669.05,"volume":7.86674716}

id: 1
data: {"source":"uniswap-v2","pair":"ETH/USDC","baseToken":"ETH","quoteToken":"USDC","price":"1660.749526","timestamp":"2026-12-01T00:22:52.592Z","blockNumber":26531655,"detail":{"pair":"0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc","baseToken":"WETH","quoteToken":"USDC","price":"1660.749526","reserve0":"8289433200970","reserve1":"4991380739688467948401","source":"Sync","blockNumber":26531655,"transactionHash":"0x5549…271d","logIndex":271,"timestamp":"2026-12-01T00:22:52.592Z","lpFeeBps":30,"gas":{…},"quotes":[…]}}
```

The V2, V3 and V4 `detail`s also carry `lpFeeBps`, `gas` and `quotes`
(trimmed above).

### Thin clients

Plain HTML plus ES modules, with no build step. Each page opens an
`EventSource` on the API at `http://127.0.0.1:3000` (the API must be running,
in either mode) and reads the source's DTO from each event's `detail`.

| Page (under `client/src/sse/`) | Shows |
| --- | --- |
| `coinbase/coinbase-cex-advanced-trade-api-eth-usdc-price.html` | Coinbase CEX live price (Advanced Trade API) with the 24h change |
| `coinbase/coinbase-cex-exchange-api-eth-usd-candles.html` | Coinbase CEX candles (Exchange API): the current candle's OHLCV and a table of recent candles. The table updates the forming candle in place |
| `ethers/uniswap-v2-dex-onchain-ethers-eth-usdc-spot-price.html` | The Uniswap V2 DEX on-chain spot price with its block, its source (snapshot or `Sync` event), the pool's reserves, and Etherscan links |
| `ethers/uniswap-v3-dex-onchain-ethers-eth-usdc-spot-price.html` | The Uniswap V3 DEX exact mid price, `sqrtPriceX96`, tick and in-range liquidity, the mid price placed inside its liquidity range and tick-spacing bucket, and an execution table per ticket size (Δ from spot, LP fee, price impact, all-in price and what leaves the wallet) |
| `ethers/uniswap-v4-dex-onchain-ethers-eth-usdc-spot-price.html` | The same for the Uniswap V4 DEX pool, plus its identity (`PoolManager`, `StateView`, `PoolKey`, `PoolId`), its fees per direction (LP, protocol, total) and a protocol fee column in the execution table |

Each page uses the shared `client/src/sse/common/sseConnect.js` `EventSource`
wrapper, and the browser reconnects on its own if the server restarts.

The pages must be served over HTTP, from an origin the API allows by CORS
(`src/main.ts`): VS Code's Live Server on port 5500, or WebStorm's built-in
server on port 63342 (right-click a page → **Open in Browser**). Opened as
`file://`, the browser blocks the ES module imports.

#### With VS Code Live Server

1. Install the **Live Server** extension (`ritwickdey.LiveServer`) from the
   VS Code Extensions view.
2. Start the API in a terminal: `pnpm start:local` (or `pnpm start:dev`).
3. Open this repository's folder (the one with `package.json`) in VS Code,
   so Live Server serves it as its root.
4. Open one of the pages above, right-click in the editor and choose **Open
   with Live Server**. It opens at
   `http://127.0.0.1:5500/client/src/sse/<page>`, for example
   http://127.0.0.1:5500/client/src/sse/ethers/uniswap-v3-dex-onchain-ethers-eth-usdc-spot-price.html.
   Once Live Server is running (**Go Live** in the status bar), the other
   pages open in another tab at their own path.
5. The page shows **Connected!** and appends each event as it arrives. Live
   Server reloads it whenever you save a file.

If it doesn't connect, check the browser console:

- **A CORS error** means the page's origin isn't allowed. Only port 5500
  (`127.0.0.1` and `localhost`) is allowed, and Live Server picks another port
  when 5500 is taken. Free port 5500, pin it with
  `"liveServer.settings.port": 5500` in `.vscode/settings.json`, or add your
  origin in `src/main.ts`.
- **Connection refused** means the API isn't running on port 3000.
- **404s for the page's modules** mean the opened folder isn't the repository
  root: the path after `:5500/` must start with `client/`.

The pages load their styles (Pico CSS) from the jsDelivr CDN. Offline they
still work, unstyled.

## Local mode: no network needed

`pnpm start:local` runs the whole app with no external dependencies. It
starts local stand-ins for every upstream (`local/`), then `pnpm start:dev`
pointed at them:

| Stand-in | Address | Serves |
| --- | --- | --- |
| Coinbase REST (`local/mock-coinbase.ts`) | `http://127.0.0.1:8081` | The Advanced Trade and Exchange routes the app calls: server time, the ETH-USDC product (a price that random-walks from 1667.13, changing on about 70% of polls), and both candle routes. Behind the candles is one trade tape: one-minute buckets whose volume grows with the time that passes (0.05 to 0.6 ETH a second) |
| Ethereum JSON-RPC over WebSocket (`local/mock-chain.ts`) | `ws://127.0.0.1:8545` | Chain id 1, with the Uniswap V2 pair, V3 pool and V4 `PoolManager`/`StateView` at their mainnet addresses, hydrated from the pool state recorded in `src/ethers/__fixtures__/`. Every 2 s it mines a block of ABI-encoded logs, in a round of 9 (`MOCK_CHAIN_ROUND`): two swaps on each pool, then liquidity added to each. A swap trades 100 to 20,000 USDC either way: against the reserves on V2 (`Sync` then `Swap`, one transaction), at the pool's price after its fee on V3/V4. Liquidity: V2 `Sync` + `Mint`, V3 `Mint`, V4 `ModifyLiquidity` |

The app runs unchanged: same code and startup checks (the stand-ins pass
them), and the same SSE endpoints, curl scripts and thin clients. Only the
upstream URLs differ. The launcher (`local/start-local.ts`) sets them in the
app's environment, which takes precedence over `.env` / `.env.dev.local`. It
also pins the pool addresses and settings to what the stand-ins serve and
turns off `ETHERS_HTTP_RPC_URL` and the Coinbase API key, so nothing in a
`.env` file can reach a real network. Ctrl-C stops the app and the
stand-ins. (pnpm prints `ELIFECYCLE Command failed.` on any Ctrl-C, once per
nested `pnpm` run. That's harmless.)

Settings, read from the environment:

| Variable | Default | Purpose |
| --- | --- | --- |
| `MOCK_COINBASE_PORT` | `8081` | Coinbase stand-in port |
| `MOCK_RPC_PORT` | `8545` | Ethereum stand-in port |
| `MOCK_EVENT_MS` | `2000` | How often the chain mines a block with an event. `0`: never, so only the start-up snapshots are served |
| `MOCK_WRONG_PAIR_EVERY` | `0` | Answer every Nth Coinbase price poll with BTC-USDC, to see the app skip it (`Poll n failed: coinbase priced BTC/USDC, expected ETH/USDC`). `0`: never |

For example, `MOCK_WRONG_PAIR_EVERY=5 MOCK_EVENT_MS=500 pnpm start:local`.

To run the app some other way (e.g. `pnpm start:debug` or an IDE debugger),
start only the stand-ins with `pnpm mock:upstreams`. It prints the
environment variables to run the app with.

Keep in mind:

- **Prices are synthetic.** The three pools start from states recorded at
  different blocks (V2 ≈ 1667, V3 ≈ 1657, V4 ≈ 1697 USDC), so spreads between
  sources mean nothing. The quotes are still computed by the app's real
  Uniswap math against the recorded tick data.
- **Swaps stay inside the current tick-spacing bucket**, so the in-range
  liquidity each `Swap` reports stays consistent with the recorded ticks, and
  the V3/V4 price moves within about 0.1%. V3/V4 swap amounts are priced at
  the pool's mid plus its fee, not simulated through the curve.
- **Liquidity events don't change what the V3/V4 pools serve:** the stand-in
  adds liquidity far out of range, so the price state and tick data stay as
  recorded (the app still re-reads them, as it would on mainnet).
- **Events the stand-in never emits:** V2/V3 `Burn`, `ProtocolFeeUpdated`,
  reorgs and disconnects. `eth_call` ignores the block tag and answers with
  the latest state. The unit tests cover those paths with in-memory fakes.

`local/local-mode.spec.ts` runs `AppModule` against the stand-ins on free
ports and reads events from every SSE endpoint (prices and volume), so
`pnpm check` catches a stand-in that drifts from what the app calls.

## How it works

```mermaid
flowchart LR
    subgraph app["rules-engine-svc"]
        direction LR
        sdkA["CoinbaseSdkService<br/>(CBAdvancedTradeClient)"]
        sdkE["CoinbaseExchangeSdkService<br/>(CBExchangeClient)"]
        svc["CoinbaseService<br/>SDK response → PriceUpdate<br/>one shared stream per topic"]
        ctl["CoinbaseSseController<br/>stream → MessageEvent"]
        sdkW["EthersSdkService<br/>(WebSocketProvider + V2 pair, V3 pool,<br/>V4 PoolManager + StateView Contracts)"]
        esvc["EthersService<br/>reserves / slot0 / StateView → PriceUpdate<br/>one shared push stream per pool"]
        ectl["EthersSseController<br/>stream → MessageEvent"]
        vsvc["VolumeService (vwap)<br/>candles / Swap logs → VolumeTick"]
        wsvc["VwapService (vwap)<br/>all volume → rolling VWAP (bigint)"]
        vctl["VwapSseController<br/>stream → MessageEvent"]
        vgw["VwapGateway<br/>topics → WebSocket messages"]
        sdkA --> svc
        sdkE --> svc
        svc --> ctl
        sdkW --> esvc --> ectl
        svc --> vsvc
        esvc --> vsvc --> vctl
        vsvc --> wsvc --> vctl
        vsvc --> vgw
        wsvc --> vgw
    end
    cbA["api.coinbase.com"] --> sdkA
    cbE["api.exchange.coinbase.com"] --> sdkE
    eth["Ethereum node (wss)<br/>Uniswap V2 Sync/Swap/Mint/Burn, V3 Swap/Mint/Burn,<br/>V4 PoolManager Swap/ModifyLiquidity by PoolId"] -- "eth_subscribe logs" --> sdkW
    ctl -- "text/event-stream" --> curl["curl scripts"]
    ctl -- "text/event-stream" --> html["HTML thin clients"]
    ectl -- "text/event-stream" --> curl
    ectl -- "text/event-stream" --> html
    vctl -- "text/event-stream" --> curl
    vgw -- "WebSocket (ws://…/vwap/ws)" --> wsclient["ws-client.mjs, browsers, services"]
    svc -. "Observable&lt;PriceUpdate&gt;" .-> other["other services<br/>(e.g. an aggregator)"]
    esvc -. "Observable&lt;PriceUpdate&gt;" .-> other
```

Each upstream follows the same layers:

1. **SDK module** (`src/coinbasesdk/`, `src/coinbaseexchangesdk/`): a dynamic
   module wrapping one [`coinbase-api`](https://github.com/tiagosiebler/coinbase-api)
   client, configured from env. It makes one call at startup to check the
   connection, so the app fails fast if Coinbase is unreachable.
2. **Domain service** (`src/coinbase/coinbase.service.ts`): maps SDK responses
   to the `TokenPrice` and `Candle` DTOs, and owns one shared stream per
   topic: `ethUsdcPrice$` (`PriceUpdate`s wrapping `TokenPrice`) and
   `ethUsdCandles$`. Each is built once with `sharedPollingStream`
   (`src/common/stream-utils.ts`):

   ```ts
   timer(0, 5000).pipe(
     mergeMap((n) => defer(fetch).pipe(catchError(() => EMPTY))), // a failed poll is skipped, not fatal
     distinctUntilChanged(key),                                    // emit only on change
     shareReplay({ bufferSize: 1, refCount: true }),               // one poll for every consumer
   );
   ```

   However many consumers subscribe (SSE clients or other services),
   Coinbase sees one request per 5 seconds per feed. A consumer that
   subscribes mid-stream gets the latest value immediately. Polling stops
   when the last consumer unsubscribes.

   The price feed only ever reads `ETH-USDC`: `COINBASE_PRODUCT_ID` set to
   anything else stops the app at startup, and a response whose base/quote
   currencies are not ETH/USDC is logged and skipped like a failed poll.
3. **SSE controller** (`src/coinbase/coinbase.sse.controller.ts`): serves each
   of the service's streams with `sharedSseStream` (`src/common/sse-utils.ts`),
   which only maps values to `MessageEvent`s. The SSE event `id` counts the
   events sent (0, 1, 2…) and is the same for every client.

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
3. **Shared stream** (`EthersService.ethUsdcV2Price$`): built once with
   `sharedEventStream` (`src/common/stream-utils.ts`). `retry` with backoff
   resubscribes after a disconnect, and the fresh snapshot fills the gap.
   Then come `distinctUntilChanged(reserve0/reserve1)` (a liquidity change
   moves the quotes even at the same price) and
   `shareReplay({ bufferSize: 1, refCount: true })`, which give one
   `eth_subscribe` for all consumers, removed when the last one leaves. Each
   value is a `PriceUpdate` wrapping the `SpotPriceWithQuotes`.
4. **SSE controller** (`src/ethers/ethers.sse.controller.ts`): serves each of
   the service's streams with `sharedSseStream`, like the Coinbase one.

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
3. **Shared stream** (`EthersService.ethUsdcV3Price$`): `sharedEventStream`
   keyed on `sqrtPriceX96`, `liquidity` and the liquidity range ticks.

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

## One price shape for every source

Every price feed emits a `PriceUpdate` (`src/common/dto/price-update.ts`).
Its top-level fields mean the same thing whatever the source, and `detail`
holds the source's own DTO:

| Field | Meaning |
| --- | --- |
| `source` | `coinbase`, `uniswap-v2`, `uniswap-v3` or `uniswap-v4` |
| `pair`, `baseToken`, `quoteToken` | always `ETH/USDC`, `ETH`, `USDC`. WETH (V2/V3) is reported as `ETH`; `detail.baseToken` keeps `WETH` |
| `price` | USDC per ETH, a decimal string. Coinbase: the last trade. Uniswap: the pool's mid, before fees |
| `timestamp` | ISO-8601 time the app read the price |
| `blockNumber` | the block the price is from; `null` for Coinbase |
| `detail` | `TokenPrice`, `SpotPriceWithQuotes`, `V3SpotPriceWithQuotes` or `V4SpotPriceWithQuotes` |

Every `PriceUpdate` is built by `toEthUsdcPriceUpdate`
(`src/common/price-utils.ts`), which throws on any pair but ETH (or WETH) /
USDC. Before that, each source checks at startup that it reads ETH/USDC: the
V2 pair and V3 pool must hold USDC/WETH on chain, the V4 `PoolKey` must be
native ETH/USDC, and `COINBASE_PRODUCT_ID` must be `ETH-USDC`.

`CoinbaseService` and `EthersService` own the shared streams and are exported
by their modules; the SSE controllers are just one consumer. Another
service can import `CoinbaseModule` and `EthersModule`, inject both services
and merge the streams into one, tagged by `source`, without extra polls or
subscriptions:

```ts
@Injectable()
export class EthUsdcPriceFeeds {
  readonly all$: Observable<PriceUpdate>;

  constructor(coinbase: CoinbaseService, ethers: EthersService) {
    this.all$ = merge(
      coinbase.ethUsdcPrice$,
      ethers.ethUsdcV2Price$,
      ethers.ethUsdcV3Price$,
      ethers.ethUsdcV4Price$,
    );
  }
}
```

`src/price-feeds.spec.ts` runs exactly that against the real modules.

## VWAP: trade volume per source

The `vwap` module (`src/vwap/`) streams the ETH/USDC volume traded on each
price source: the weights of a volume-weighted average price. Over any set
of ticks from one or more sources:

```text
VWAP = Σ quoteVolume / Σ baseVolume        (USDC / ETH)
```

That's every trade's price weighted by the **ETH** it traded, the textbook
VWAP (`vwap()` in `src/vwap/volume-math.ts`). Each tick carries both sides
of its trades: `baseVolume` (ETH) is the weight, the denominator, and
`quoteVolume` (USDC) is price × weight, the numerator. Weighting prices by
USDC volume instead would compute a different average, biased toward the
higher prices; `volume-math.spec.ts` shows the two apart.

`VolumeService` (`src/vwap/volume.service.ts`) builds one stream per source:

| Source | Volume per tick | Ticks with volume 0 |
| --- | --- | --- |
| Coinbase | The growth of each ETH-USDC one-minute candle's `volume` between polls, every 5 s. Candles come from the Advanced Trade API (`GET /api/v3/brokerage/market/products/ETH-USDC/candles`), as it lists ETH-USDC; the Exchange API candle feed above is ETH-USD. `quoteVolume` is estimated as the ETH volume × the candle's close (`estimated: true`) | none: a tick only when volume traded |
| Uniswap V2 | Each pair `Swap`: USDC `amount0In + amount0Out` and WETH `amount1In + amount1Out` (as the Uniswap subgraph counts it; a normal swap has one of each) | each `Mint` and `Burn` |
| Uniswap V3 | Each pool `Swap`: `abs(amount0)` USDC and `abs(amount1)` WETH. In the USDC/WETH pool, **USDC is token0** | each `Mint` and `Burn` |
| Uniswap V4 | Each `PoolManager` `Swap` of the pool: `abs(amount1)` USDC and `abs(amount0)` ETH. In the ETH/USDC pool, native ETH is currency0, so **USDC is currency1** | each `ModifyLiquidity` and `ProtocolFeeUpdated` |

Which amount is USDC comes from each pool's token order, which the app
checks at startup, not from a fixed `amount0`/`amount1`. Uniswap amounts are
exact, read from the log; the input side includes the swap fee, as a trade's
notional does.

V2 volume is read from `Swap` rather than `Sync`. `Sync` carries the
reserves after any change (a swap, a mint, a burn) but no amounts. Its swap's
amounts would have to be matched from the `Swap` log that follows it in the
same transaction. `Swap` has them all, and `Mint`/`Burn` mark the liquidity
changes.

The on-chain swaps come from `EthersService` (`v2PoolEvents()`,
`v3PoolEvents()`, `v4PoolEvents()`): the same decoded logs, over the same
WebSocket, as the price streams. ethers shares one `eth_subscribe` per event
between the two.

A volume stream differs from a price stream in three ways:

- **Nothing is replayed.** Volume is an increment: a consumer, or an SSE
  client, gets only the volume traded after it subscribed.
- **Nothing is deduplicated.** Two identical swaps are two trades.
- **Counting starts at subscription.** Coinbase's first poll is a baseline:
  volume already in a candle then is not counted. After a WebSocket
  disconnect the on-chain streams resubscribe with backoff, and swaps mined in
  between are missed (there is no snapshot of volume to refill them).

Each stream is shared by all its consumers, like the price streams, and
runs only while someone subscribes. `VwapModule` exports `VolumeService` for
services that compute a VWAP (e.g. over a window, or across sources).

An event from `./scripts/vwap/sse-volume-curl.sh uniswap-v3` (one trade of
10.27 WETH for 17,024.93 USDC):

```text
id: 0
data: {"source":"uniswap-v3","pair":"ETH/USDC","event":"Swap","baseVolume":"10.269885103169268500","quoteVolume":"17024.934355","price":"1657.753147","estimated":false,"blockNumber":26531514,"transactionHash":"0x…","logIndex":0,"candleStart":null,"timestamp":"2026-12-04T10:22:16.401Z"}
```

Volumes are decimal strings with every digit of the token (18 for ETH, 6 for
USDC), so they convert back to raw units exactly. `price` is the average
price the tick's volume traded at (`null` for volume 0).

## Rolling VWAP: one composite price

`VwapService` (`src/vwap/vwap.service.ts`) merges the four volume streams
into one time-bounded window and emits the composite ETH/USDC price of the
trades in it:

```text
VWAP = Σ quoteVolume / Σ baseVolume   over every source's trades seen in the last VWAP_WINDOW_SECONDS
```

Each trade weighs by the ETH it traded, whichever venue it was on, so a
source with more volume moves the composite more. The prices are those the
trades executed at, carried by the volume ticks: on-chain, the swap's own
amounts; on Coinbase, the candle's close. The pools' mid prices from the
price streams aren't used, because a mid isn't a price anyone traded at.

**The price is a bigint.** `VwapService.ethUsdcVwap$` emits `RollingVwap`s
(`src/vwap/rolling-vwap.ts`), where `price` is raw USDC per 1 ETH:
10⁻⁶ USDC units, USDC's own precision, rounded down. For example,
`1667123456n` is 1667.123456 USDC. The volumes are bigints too: `baseVolume`
in wei and `quoteVolume` in 10⁻⁶ USDC. Sums are kept exact, overall and per
source, as trades enter and leave: no floating point anywhere. JSON has no
bigint, so the SSE endpoint sends them as exact decimal strings
(`toRollingVwapDto`).

The stream emits:

| `trigger` | When | `tick` |
| --- | --- | --- |
| `start` | on subscribe: the window starts empty (`price: null`) | `null` |
| `tick` | a volume tick arrives from any source, after it is added: the VWAP **appended to that trade tick**. A zero-volume tick (a liquidity event) leaves the price unchanged | the `VolumeTick` |
| `expiry` | the oldest trade leaves the window with no new tick to update it, so the value is never older than the window says | `null` |

The window:

- **Trades are timed when the app sees them.** A trade seen at `t` counts
  until `t + VWAP_WINDOW_SECONDS`, excluded. The time isn't the block time:
  the app doesn't read block timestamps, and Coinbase volume has none.
- **`windowComplete` is `false` until the stream has run for a whole
  window.** The window starts empty when the first consumer subscribes, and
  until then holds less than `VWAP_WINDOW_SECONDS` of trades. Volume is only
  counted from subscription (see above), so there is no history to backfill.
- **`sources`** gives each source's part: its volume, trade count and own
  VWAP. The composite always lies between the lowest and highest of them.
- **It is shared like a price.** One window, one subscription to each
  source's volume for all consumers, and a late consumer gets the latest
  value at once. The window is dropped when the last consumer leaves.
- **Coinbase's USDC volume is an estimate** (ETH volume × candle close), and
  it is part of the composite.

`VWAP_WINDOW_SECONDS` (default `300`, 1 to 86,400) sets the window. Another
service can import `VwapModule` and use `VwapService.ethUsdcVwap$` directly,
with the bigints.

An event from `./scripts/vwap/sse-vwap-curl.sh` (local mode, a 30 s window;
the appended `tick` is trimmed). The composite, 1670.243590, is 53,919.03
USDC over 32.28 ETH, between the sources' own 1652.89 and 1697.40:

```text
id: 11
data: {"pair":"ETH/USDC","price":"1670.243590","baseVolume":"32.282136253064636967","quoteVolume":"53919.031159","trades":8,"sources":{"coinbase":{"price":"1667.596546","baseVolume":"4.961387190000000000","quoteVolume":"8273.592144","trades":3},"uniswap-v2":{"price":"1652.886606","baseVolume":"6.230406282557224943","quoteVolume":"10298.155095","trades":1},"uniswap-v3":{"price":"1655.388605","baseVolume":"10.745762656597278209","quoteVolume":"17788.413054","trades":2},"uniswap-v4":{"price":"1697.398121","baseVolume":"10.344580123910133815","quoteVolume":"17558.870866","trades":2}},"windowSeconds":30,"windowStart":"2026-12-04T11:50:58.619Z","windowEnd":"2026-12-04T11:51:28.619Z","windowComplete":false,"trigger":"tick","tick":{"source":"coinbase","event":"Candle",…}}
```

### Over WebSocket

`VwapGateway` (`src/vwap/vwap.gateway.ts`) serves the same streams over a
plain WebSocket at `ws://127.0.0.1:3000/vwap/ws`, on the app's HTTP port. It
uses Nest's `ws` adapter (`@nestjs/platform-ws`), so any WebSocket client
works: no Socket.IO client needed. Over one connection a client subscribes
to any number of topics, and can unsubscribe without disconnecting:

| Topic | Messages | Like |
| --- | --- | --- |
| `vwap` | `{"event":"vwap","data":RollingVwapDto}`, the latest at once, then every update | `GET /vwap/sse/eth-usdc-vwap/` |
| `volume/coinbase`, `volume/uniswap-v2`, `volume/uniswap-v3`, `volume/uniswap-v4` | `{"event":"volume","data":VolumeTick}`, from the time of subscription | `GET /vwap/sse/{source}/eth-usdc-volume/` |

Messages are JSON, `{"event": …, "data": …}` both ways:

| Client sends | Server answers |
| --- | --- |
| `{"event":"subscribe","data":{"topic":"vwap"}}` | `{"event":"subscribed","data":{"topic":"vwap"}}`, then the topic's messages. Subscribing to a topic again only repeats the ack |
| `{"event":"unsubscribe","data":{"topic":"vwap"}}` | `{"event":"unsubscribed","data":{"topic":"vwap"}}`; the topic's messages stop |
| a subscribe or unsubscribe without a known topic | `{"event":"error","data":{"message":…,"topics":[…]}}`, listing the topics |

The ack always comes before the topic's first message. Anything else (not
JSON, or another `event`) is ignored by Nest's `ws` adapter, with no answer.
Closing the connection ends all of its subscriptions.

The topics are the services' shared streams, so SSE clients, WebSocket
clients and other services share one window and one upstream subscription
per source: the same events, at the same times, on both transports.

A session with `./scripts/vwap/ws-client.mjs vwap volume/uniswap-v3` (local
mode, VWAP data trimmed):

```text
Received message: {"event":"subscribed","data":{"topic":"vwap"}}
Received message: {"event":"vwap","data":{"pair":"ETH/USDC","price":null,"trades":0,…,"trigger":"start","tick":null}}
Received message: {"event":"subscribed","data":{"topic":"volume/uniswap-v3"}}
Received message: {"event":"vwap","data":{"pair":"ETH/USDC","price":"1657.411867","trades":1,…,"trigger":"tick","tick":{"source":"uniswap-v3","event":"Swap",…}}}
Received message: {"event":"volume","data":{"source":"uniswap-v3","pair":"ETH/USDC","event":"Swap","baseVolume":"8.037406896697046109","quoteVolume":"13321.293578","price":"1657.411867",…}}
```

From a browser:

```js
const ws = new WebSocket('ws://127.0.0.1:3000/vwap/ws');
ws.onopen = () => ws.send(JSON.stringify({ event: 'subscribe', data: { topic: 'vwap' } }));
ws.onmessage = ({ data }) => {
  const { event, data: vwap } = JSON.parse(data);
  if (event === 'vwap') console.log(vwap.price, vwap.trades);
};
```

- **Origins:** browsers don't apply CORS to WebSockets, so the gateway
  checks the handshake's `Origin` itself. It accepts the thin clients'
  origins (`ALLOWED_ORIGINS` in `src/app.setup.ts`, the same list as CORS),
  and clients that send no `Origin` (scripts and services, not browsers).
  Any other origin gets a 401.
- **Reconnecting is up to the client.** Unlike `EventSource`, a WebSocket
  doesn't reconnect on its own: after a drop, reconnect and subscribe again.
  The server doesn't ping idle connections either.
- **The app must be set up with the `ws` adapter.** `setupApp()`
  (`src/app.setup.ts`) does it, with CORS, in `main.ts` and in the tests.
  An app created without it falls back to Nest's Socket.IO adapter, which
  isn't installed, and exits at startup.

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
| `COINBASE_PRODUCT_ID` | `ETH-USDC` | Price feed product. It can only be `ETH-USDC`: any other value stops the app at startup |
| `COINBASE_CANDLE_PRODUCT_ID` | `ETH-USD` | Candle feed product |
| `COINBASE_CANDLE_GRANULARITY` | `60` | Candle width in seconds: `60`, `300`, `900`, `3600`, `21600` or `86400`. Any other value stops the app at startup |
| `COINBASE_API_BASE_URL` | `https://api.coinbase.com` | Advanced Trade API URL |
| `COINBASE_EXCHANGE_API_BASE_URL` | `https://api.exchange.coinbase.com` | Exchange API URL |
| `COINBASE_API_KEY` / `COINBASE_API_SECRET` | unset | Optional CDP API key. Only authenticated Advanced Trade endpoints need it, and the current feeds don't use them |
| `ETHERS_WS_RPC_URL` | `wss://ethereum-rpc.publicnode.com` | Ethereum mainnet WebSocket JSON-RPC URL (`ws://`/`wss://`). It may embed a provider key; only its host is logged. |
| `ETHERS_PAIR_ADDRESS` | `0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc` | Uniswap V2 pair to watch. It must hold USDC (token0) and WETH (token1), or the app stops at startup |
| `ETHERS_HTTP_RPC_URL` | (unset) | Optional HTTP JSON-RPC URL on the same chain. When set, reads (`eth_call`, `eth_blockNumber`, `eth_gasPrice`) go over HTTP: one request per call, a 10 s timeout, the chain id checked at boot. Subscriptions stay on the WebSocket. Only its host is logged. |
| `ETHERS_V3_POOL_ADDRESS` | `0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640` | Uniswap V3 pool to watch (default: USDC/WETH 0.05%). It must hold USDC (token0) and WETH (token1), or the app stops at startup. Its fee tier and tick spacing are read from the pool |
| `ETHERS_V4_POOL_MANAGER_ADDRESS` | `0x000000000004444c5dc75cB358380D2e3dE08A90` | Uniswap V4 singleton `PoolManager` whose events are watched. |
| `ETHERS_V4_STATE_VIEW_ADDRESS` | `0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227` | Uniswap V4 `StateView` lens for reads. It must read the `PoolManager` above, or the app stops at startup |
| `ETHERS_V4_POOL_FEE` | `500` | V4 `PoolKey.fee` (hundredths of a bip). A dynamic fee (`0x800000`) stops the app at startup |
| `ETHERS_V4_POOL_TICK_SPACING` | `10` | V4 `PoolKey.tickSpacing` |
| `ETHERS_V4_POOL_HOOKS` | `0x0000000000000000000000000000000000000000` | V4 `PoolKey.hooks`. A hook with swap permissions stops the app at startup. The `PoolKey`'s `PoolId` must be initialized |
| `VWAP_WINDOW_SECONDS` | `300` | Length of the rolling VWAP window, in whole seconds from 1 to 86,400. Any other value stops the app at startup |

The price feeds always serve ETH/USDC. The candle feed's path says
`eth-usd`, but it serves whichever `COINBASE_CANDLE_PRODUCT_ID` is configured.

## Development

| Command | What it does |
| --- | --- |
| `pnpm check` | lint, typecheck, unit tests, then build. Stops at the first failure |
| `pnpm start:local` | run in watch mode against the local stand-ins (see [Local mode](#local-mode-no-network-needed)) |
| `pnpm start:dev` | run in watch mode against the real upstreams |
| `pnpm mock:upstreams` | run only the local stand-ins, and print the env to run the app with |
| `pnpm lint` | ESLint with `--fix`, over `src/` and `local/` |
| `pnpm typecheck` | typecheck `src/` and `local/`, including specs (`nest build` skips `*.spec.ts`) |
| `pnpm test` | the tests in `src/` and `local/` |

### Tests

- **Unit** (`src/**/*.spec.ts`): the controllers and services with the SDKs
  stubbed, using Jest fake timers. They cover DTO mapping, change detection,
  skipped failures, the shared poll, config, and the candle window.
- **Services without SSE** (`coinbase.service.spec.ts`,
  `ethers.service.spec.ts`): each stream consumed directly, its
  `PriceUpdate` shape, the ETH/USDC checks, and one upstream shared between an
  SSE client and another consumer.
- **Aggregate** (`src/price-feeds.spec.ts`): a service outside the price
  modules merges all four feeds through Nest DI.
- **VWAP** (`src/vwap/*.spec.ts`): the volume math (which side is USDC per
  pool, V2 in + out, the VWAP formula, Coinbase candle deltas), and
  `VolumeService` per source with the SDKs faked: volume-0 ticks, no
  deduplication or replay, shared listeners, reconnects, and the SSE
  endpoint. The rolling VWAP: the window's exact bigint sums against a
  recount over thousands of trades, its boundary, expiry emissions,
  `windowComplete`, and `VwapService` across all four sources (sharing,
  replay, config).
- **WebSocket** (`src/vwap/vwap.gateway.spec.ts`): the gateway with fake
  sockets: acks before data, topics per client, unsubscribe, errors, closed
  sockets, cleanup on disconnect, and the origin check.
- **Local mode** (`local/local-mode.spec.ts`): the whole app against the
  stand-ins over real sockets on free ports, reading every SSE endpoint and
  the WebSocket gateway (topics, origins, paths), plus
  the launcher's environment and the stand-ins' options.
- `src/ethers/__fixtures__/fake-ethers-sdk.ts` is the in-memory
  `EthersSdkService` (recorded mainnet pool state) the ethers specs share. It
  is excluded from the build.

### CI

`.github/workflows/ci.yml` runs install (`--frozen-lockfile`), lint, the tests
(including local mode, which needs no network) and build on every push and
pull request. The pnpm version
comes from `packageManager` in `package.json`. To upgrade pnpm, bump that field,
run `pnpm install`, and commit the lockfile in the same commit.

## Project layout

```text
src/
  app.setup.ts                      setupApp: CORS and the WebSocket adapter; allowed origins
  sdk/sdk.common.ts                 SdkServiceBase lifecycle and status (shared)
  common/dto/price-update.ts        PriceUpdate: the shape every price feed emits
  common/price-utils.ts             toEthUsdcPriceUpdate: source DTO → PriceUpdate, ETH/USDC check
  common/stream-utils.ts            sharedPollingStream, sharedEventStream (no SSE)
  common/sse-utils.ts               sharedSseStream: stream → SSE MessageEvents
  common/message-utils.ts           toMessageEvent: DTO → SSE MessageEvent
  coinbasesdk/                      Advanced Trade API client module
  coinbaseexchangesdk/              Exchange API client module (CandleTuple, CandleWindow)
  coinbase/                         domain service (shared streams), SSE controller, DTOs, module
  etherssdk/                        ethers WebSocket provider + Uniswap V2 pair + V3 pool + V4 PoolManager/StateView (reconnects)
  vwap/                             VolumeService (trade volume per source), volume-math.ts (VWAP,
                                    candle deltas), rolling-vwap.ts (the window, the rollingVwap
                                    operator), VwapService (the composite VWAP), SSE controller,
                                    VwapGateway (WebSocket), DTOs, module
  ethers/                           spot price domain service (shared streams), SSE controller, DTOs, module,
                                    execution-quotes.ts (shared quote builder, V2 math),
                                    uniswap-v3-math.ts (TickMath, SqrtPriceMath, SwapMath, swap loop),
                                    uniswap-v4-math.ts (PoolId, hooks, fees, V4 SwapMath and swap loop)
client/
  src/sse/common/sseConnect.js      shared EventSource wrapper
  src/sse/coinbase/                 thin client pages and their scripts
  src/sse/ethers/                   on-chain V2, V3 and V4 pages and their scripts
  util/utils.js                     per-feed link builders
local/
  start-local.ts                    pnpm start:local: the stand-ins, then pnpm start:dev pointed at them
  mock-upstreams.ts                 starts both stand-ins; localAppEnv; pnpm mock:upstreams
  mock-coinbase.ts                  Coinbase REST stand-in
  mock-chain.ts                     Ethereum JSON-RPC (WebSocket) stand-in
  local-mode.spec.ts                the app against the stand-ins
scripts/coinbase/                   curl SSE clients
scripts/ethers/                     curl SSE clients
scripts/vwap/                       curl SSE clients for the volume streams (source as argument) and the VWAP;
                                    ws-client.mjs, a WebSocket client (topics as arguments)
```

## License

[MIT](./LICENSE).

# Failure state: bugs found by the e2e suite

The bugs the e2e suite found while the on-chain ETH/USDC feeds were built
(ethers v6 `WebSocketProvider`; Uniswap V2 `Sync`, then the chaos suite and
Uniswap V4 `PoolManager` events), and how each was fixed. The unit tests (fake SDK, fake timers)
passed through all of them. Each needed a real WebSocket, a real node (anvil)
and real Nest lifecycle hooks to show up.

The first run had 5 of 9 tests failing, and Jest never exited (killed after
300 s). #2 later turned out to be intermittent and independent of #1, and was
only pinned down by running the spec in a loop.

| # | Symptom | Kind | Status |
| --- | --- | --- | --- |
| 1 | `provider destroyed; cancelled request (operation="eth_unsubscribe")` fails tests at `app.close()` | App bug (ethers internals) | Fixed in `src/etherssdk/ethers.sdk.service.ts` |
| 2 | `setReserves` transaction intermittently reverts (out of gas) | Test bug (gas estimate depends on the block timestamp) | Fixed in `test/support/ethers-anvil.ts` |
| 3 | Jest doesn't exit after the run | Test bug (a socket leaked on a failed boot) | Fixed in `test/ethers.e2e-spec.ts` |
| 4 | Under 1.5 s of HTTP latency, the first `Sync` after subscribing is missed by the subscription | App bug (subscription not yet live on the node; found by `test/ethers-chaos.e2e-spec.ts`) | Fixed in `src/etherssdk/ethers.sdk.service.ts` |
| 5 | Chaos tests pass or fail depending on timing | Test bugs (stale journal entries; receipt polling inside a timed race) | Fixed in `test/ethers-chaos.e2e-spec.ts` |
| 6 | The app freezes on the first V4 `Swap`: no test timeout fires, Jest never exits | App bug (V4 logs not decoded through a topic filter; `NaN` tick looped forever; found by `test/ethers-v4.e2e-spec.ts`) | Fixed in `src/etherssdk/ethers.sdk.service.ts` and `src/ethers/uniswap-v3-math.ts` |

---

## 1. Unhandled `eth_unsubscribe` rejection when the provider is destroyed

**Symptom.** 4 tests failed during teardown, all with the same error:

```text
provider destroyed; cancelled request (operation="eth_unsubscribe", code=UNSUPPORTED_OPERATION, version=6.17.0)

  > 192 |     await this._rpcServer.destroy();
    at WebSocketProvider.destroy (ethers/src.ts/providers/provider-jsonrpc.ts:1180:29)
    at EthersSdkService.onApplicationShutdown (src/etherssdk/ethers.sdk.service.ts:192:27)
    at Proxy.close (@nestjs/core/nest-application-context.js:131:9)
```

**Root cause.** When the last SSE client leaves, `shareReplay({ refCount: true })`
tears down the stream. The domain service calls `offSync`, which calls
`contract.off('Sync')`. ethers then drops its subscriber, and
`SocketSubscriber.stop()` sends `eth_unsubscribe` fire-and-forget: it never
handles the returned promise. If the provider is destroyed before the node
replies, ethers rejects that pending request ("cancelled request"), and
nothing catches the rejection. In the tests, `app.close()` runs milliseconds
after the last client unsubscribes, so the rejection hit nearly every test.

**Production impact.** It happens at every shutdown that follows a client
disconnect. The same `provider.destroy()` also runs in `handleClose()` when the
socket drops, so a network blip with subscriptions open could also raise an
unhandled rejection. Under Node's default `--unhandled-rejections=throw`, that
crashes the process. That second path is inferred from the code, not
reproduced on its own.

**Fix.** `GuardedWebSocketProvider` in `src/etherssdk/ethers.sdk.service.ts`:

```ts
class GuardedWebSocketProvider extends WebSocketProvider {
  override send(method: string, params: Array<unknown> | Record<string, unknown>): Promise<any> {
    const result = super.send(method, params);
    result.catch(() => undefined); // ethers' own fire-and-forget calls can't go unhandled
    return result;
  }
}
```

Callers that await `send` (all of our SDK methods) still get the rejection.
The only change is that the rejected promise always has a handler. The SDK
builds every provider, on boot and on each reconnect, from this class.

**Regression coverage.** Every test in `test/ethers.e2e-spec.ts` that
subscribes and then closes the app. Most directly: "removes its Sync listener
once the last client disconnects" and "shares one Sync subscription between
clients and drops it after the last one leaves".

## 2. `setReserves` intermittently runs out of gas

**Symptom.** A test failed in its `afterEach` while resetting the pair to the
recorded reserves. It failed about half the time (2 of 4 runs of the ethers
spec), on whichever test hadn't changed the reserves:

```text
AnvilTransactionRevertedError: Transaction 0x42a7…f034 reverted in block 12 (no revert reason available).
  > 119 |       await setReserves(
    at Object.<anonymous> (ethers.e2e-spec.ts:119:7)
```

It first showed up next to #1 and looked like a knock-on effect, but it came
back after #1 was fixed. It was an independent bug.

**Diagnosis.** `setReserves` was instrumented to re-fetch the failed
transaction and run `debug_traceTransaction` with the `callTracer`:

```text
gas (limit): 27220   gasUsed: 27220   error: "out of gas"
input: setReserves(8305330471917, 4981797943927775195160)  ← the values already stored
```

**Root cause.** Like the real Uniswap V2 pair, `MockUniswapV2Pair` packs
`reserve0`, `reserve1` and `blockTimestampLast` into one storage slot, and
`_update` rewrites all three. viem estimates gas by simulating against the
latest block:

- If the simulation runs in the same second as the last block and the
  reserves are unchanged, the slot's value doesn't change. The `SSTORE` is a
  cheap no-op, and the estimate comes back at 27,220.
- When the transaction is mined, the new block's timestamp is a second later.
  `blockTimestampLast` changes, the slot really is written, the cost goes up,
  and the transaction runs out of gas at its limit.

Whether it fails depends on where the wall-clock second boundary falls,
which is why it was intermittent.

**Production impact.** None. The app only reads the chain and never sends
transactions. But a client estimating gas for a real pair would hit the same
trap. Gas estimates for state-dependent writes need headroom.

**Fix.** `setReserves` in `test/support/ethers-anvil.ts` sends a fixed
`gas: 100_000n` (it needs at most ~30k) instead of the estimate. After the
fix, the ethers spec passed 6 runs in a row (9/9 each).

**Regression coverage.** Every test's `afterEach` resets the reserves, and
several tests (e.g. "boots connected…", "shares one Sync subscription…")
reset them to values they already hold: exactly the case that failed.

## 3. Jest doesn't exit: a socket leaks when boot fails

**Symptom.** With every test passing, the run still hung:

```text
Tests:       9 passed, 9 total
Jest did not exit one second after the test run has completed.
```

`--detectOpenHandles` reported nothing, because the global (undici) WebSocket
isn't tracked. Running the tests one at a time pinned it on "refuses to boot
against a pair that does not hold USDC/WETH".

**Root cause.** That test boots `AppModule` against a pair with swapped
tokens, and `EthersService.onModuleInit` rejects as intended. But by then,
`EthersSdkService` (whose module initializes first) has already opened its
WebSocket. When `app.init()` fails, Nest doesn't run `onApplicationShutdown`.
So the socket stayed open, and the open socket kept the Jest worker alive.

**Production impact.** None. `NestFactory.create` aborts the process on a
failed init (`abortOnError` defaults to true), so the socket goes with it.

**Fix.** The test keeps the app handle and closes it even though `init()` failed:

```ts
const app = await create();
try {
  await expect(app.init()).rejects.toThrow(`Pair ${swapped} holds …, expected USDC/WETH`);
} finally {
  await app.close(); // a failed init() skips shutdown hooks; close() runs them
  process.env.ETHERS_PAIR_ADDRESS = pair;
}
```

`CLAUDE.md` (Testing) now requires this for any test that expects `app.init()`
to fail.

---

## 4. A `Sync` mined right after subscribing falls in a gap

Found by the chaos suite (`test/ethers-chaos.e2e-spec.ts`), which sends reads
over HTTP through WireMock and the WebSocket through Toxiproxy.

**Symptom.** "1500 ms of latency on eth_blockNumber" failed about 4 runs in
6. It mines a `Sync` while the snapshot's slow `eth_blockNumber` is in
flight, and expects the `Sync` to be pushed at once. Instead, the first event
came about 1.5 s later: the delayed snapshot, already carrying the new
reserves. Timing each step showed `syncListenerCount() === 1` true at 0 ms
and the transaction sent at 2 ms, but no `Sync` notification ever arrived.

**Root cause.** `contract.on('Sync')` resolves once ethers has *sent*
`eth_subscribe`, and ethers' listener count is local bookkeeping. The node
delivers logs only once it has processed the subscription. Before the HTTP
read transport, the snapshot read went over the same socket after
`eth_subscribe`, so the node saw them in order. With reads over HTTP,
`eth_blockNumber` can be answered before the subscription is live. A `Sync`
mined in between is in neither: not in the snapshot (read before it), and
not delivered (subscription not yet active). In the test the slow snapshot
happened to cover it; with a fast snapshot it would be lost until the next
`Sync`.

**Fix.** `GuardedWebSocketProvider` tracks in-flight `eth_subscribe` requests,
and `listen()` (behind `onSync`, `onSwap`, `onLiquidityChange`) resolves only
once they are confirmed. The streams already take their snapshot after those
resolve, so the snapshot is now always read after the subscription is live.
Tests that must know the subscription is live wait for the first snapshot
(or its `eth_blockNumber` in the WireMock journal), not `syncListenerCount()`.

## 5. Chaos tests that depended on timing

- **Stale journal entries.** "V3 tick reads get … after a Mint" waited for a
  `tickBitmap` request in the WireMock journal, then removed the fault stub.
  The journal still held the start-up tick reads, so the wait returned at
  once and the stub was gone before the `Mint` was processed. A direct call
  under the stub proved the fault worked (`socket hang up` × 3). Fix:
  `wiremock.resetRequests()` after the first event.
- **Receipt polling inside a timed race.** The latency test asserted the
  first event within 1.5 s of subscribing, but that window included viem's
  receipt polling (`anvil.confirm`). Fix: `sendSetReserves` (anvil mines on
  submission, no polling), and assert on the journal (no `getReserves` yet)
  instead of the wall clock.

## 6. A V4 `Swap` froze the event loop

Found by `test/ethers-v4.e2e-spec.ts`.

**Symptom.** Every test that mined a V4 `Swap` hung: no event, no Jest test
timeout, no `afterEach`, and the process never exited (killed after 10
minutes). Tests that only read `StateView` passed. One `ModifyLiquidity`
test failed intermittently. A Node diagnostic report taken on `SIGUSR2` had
an empty JavaScript stack, because the signal is only handled when the event
loop turns. Tracing to a file showed the `Swap` handler ran with
`args.length === 1` and `tick` `NaN`, then nothing more.

**Root cause.** The SDK subscribes to `PoolManager` events through a topic
filter (`poolManager.filters.Swap(poolId)`), so the node only sends this
pool's logs. Subscribed that way, ethers v6 hands the handler only the
payload with the raw log, not decoded args as with `contract.on('Swap')`.
The handler read `args[6]` as the tick: `Number(undefined)`, `NaN`.
`nextInitializedTickWithinOneWord` then never reached a word edge, and
`activeTickRange`'s scan looped forever, synchronously, so no timer could
fire. The same bug made `liquidityDelta` `undefined`, so fee collections
(`liquidityDelta` 0) weren't skipped. The unit tests use a fake SDK that
passes decoded values, so they couldn't see it.

**Fix.** `listenV4` decodes each log with the `PoolManager` ABI
(`interface.parseLog`) and drops, with a warning, any that isn't the
expected event. `nextInitializedTickWithinOneWord` throws on a tick that
isn't an integer, so a bad input fails that one update (which is skipped)
instead of freezing the app; a unit test covers it.

---

## Known limits (not bugs, not covered)

- **Chain reorgs.** A `Sync` log later removed by a reorg (`removed: true`) is
  not retracted. The stream only accepts positions newer than the last one it
  emitted, so a replacement log at a lower position would be dropped until the
  chain moves past it.
- **A silent, half-open socket.** A connection that stays open but stops
  delivering messages isn't detected. Only a `close` triggers a reconnect. A
  heartbeat (for example, a periodic `eth_blockNumber` with a timeout) would
  cover it. Toxiproxy's `timeout` toxic (`attributes: { timeout: 0 }`)
  reproduces this in `test/ethers-chaos.e2e-spec.ts`'s setup.
- **Pending requests on a dropped socket** never settle, because ethers doesn't
  reject them. The stream doesn't wait on them: it errors via `onDisconnect`
  and resubscribes on the new socket.

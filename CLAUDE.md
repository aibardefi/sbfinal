# Working on this repo

Nine full-screen sections, scroll-snapped: the borrow screen, then eight of
story. Next 16 static export (`output: "export"`), CSS Modules per section,
design tokens in `globals.css`.

The borrow screen is the odd one out and stays that way. It has its own palette
and its own typeface, declared on its own `.stage` — **not** on `:root`, because
one unscoped theme toggle would repaint eight hand-coloured screens with it. It
is also outside the `NN / 08` count: it is the product, the eight are the story
about it.

**Pushing to `main` is deploying.** Cloudflare Pages watches this repo and
rebuilds `cykablyat.vip` in 2–3 minutes. There is no separate publish step. To
let someone look before it goes live, push a branch — Pages builds every
non-production branch to its own URL and leaves the domain alone.

## Where things are

| | |
| --- | --- |
| Screen order | `src/app/page.tsx` — counters (`03 / 08`) live in each component |
| Shared coins | `src/components/coins.tsx` — never redraw one, import it |
| Shared safe | `src/components/Vault.tsx` — screen 04 only, since 02 went |
| Entrance / replay | `src/lib/useEntrance.ts`, `useReplay.ts`, `useAutoRearm.ts` |
| Response headers | `public/_headers` — Cloudflare reads this at deploy |
| Artwork budget | `--art` on `.stage` in `globals.css`; each section converts it |
| Borrow screen | `src/components/ProtocolSection.tsx` + `protocol/`; `LIVE` arms it |
| Chain layer | `src/lib/` — `chain` `rpc` `abi` `protocol` `wallet` `tx`; viem, no wagmi |
| Pools | `PoolRef` structs (V3 *or* V4), never addresses — `PoolRef`/`poolFeeOf` in `abi.ts` |
| Sizing a borrow | `CBOracle.maxCB(lending, …)` via `useBorrowLimit`; the lens is gone |
| Leverage | on; `SHOW_LEVERAGE` in `ProtocolSection.tsx` still hides it if needed |
| Wallets | `src/lib/connectors.ts` is the registry — add one there, not in the panel |
| Wallet session | `src/lib/useWalletConnection.ts` → `Providers` → `useWallet()` context |
| Connect panel | `src/components/protocol/ConnectPanel.tsx`; icons are inline SVG |
| Thresholds | `src/lib/health.ts` — 80 / 90, and every mark is computed from them |
| Handover | `public/design/` — what page 1 is pointed at and what not to change |
| Device audit | `npm run audit` — 39 viewports x 9 screens; see "Checks" below |
| CSP check | `npm run check:csp` — the meta and header policies must agree |
| Preview build | `npm run preview` — builds, serves `out/` on :6677 with `_headers` |

## Checks that have caught real bugs here

Each of these is a mistake that actually shipped or nearly shipped in this repo.
They are cheap; run them.

**`npm run audit` before shipping anything that changes a size.** Every screen is
a `scroll-snap-stop: always` panel of `min-height: 100dvh`, so a panel one pixel
taller than the viewport hides its bottom where nobody can scroll to it. The
audit asserts the fit and 18px of clearance under the lowest line, and it needs
`npm i -D playwright-core` plus a Chromium — which is why it is a script and not
part of `next build`. It has found: Join 790px on a 568px screen, a 70px coin
disc in a 600px-tall window, and the scroll cue 7px *below* the bottom edge of a
landscape iPad.

**A phone's screen size is not the viewport it gives you.** The audit lists each
phone twice for this reason. An iPhone SE advertises 568px and hands Safari about
460; at that height five of eight screens overflowed while a list of device
resolutions reported everything green. **Phones on their side are deliberately
out of scope** — that is a decision, written into the script above `VIEWPORTS`,
not an omission to be tidied up.

**Look at it. A clean build proves nothing.** `next build` was green while the
travelling coin landed *below* the safe, the "20%" wore a fat black outline it
inherited from a parent `<g stroke>`, and the mascot had a pale halo on dark
backgrounds. All three were invisible to tooling and obvious in a screenshot.

**Run the check that would fail.** Testing for semi-transparent pixels "proved"
there was no halo — the halo was fully-opaque pale pixels. `grep -c` counts
lines, and minified CSS is one line, so it reported 1 font-face out of 6. If a
check passes first time, ask what it would have to see to fail.

**One asset is usually several files.** The hat text lived in the mascot, the OG
card *and* the favicon. The favicon is a crop of his head and is easy to forget.

**Measure anything spatial the client describes in words.** "In the middle"
became a measured fraction (0.5 = midway) tested across three viewport heights,
rather than a gap tuned until it looked right on one screen.

**Deleting decoration can delete function.** The combination dial was ornament
on three safes and the part that answered the drag on the repay screen.

**`git fetch` before editing.** Other sessions push here. A push was rejected
after another agent changed the same two files; merging kept both.

**Shipped ≠ seen.** Everything in `public/` keeps its filename when its contents
change, so caches serve stale art. `_headers` now sets `must-revalidate` on
`/assets/*` and `/og.png`. Cloudflare's *Browser Cache TTL* must stay on
**Respect Existing Headers** or it overrides that.

**When something "doesn't work", find the test that halves the problem before
applying any fix.** `…/assets/kapibara.webp?v=2` is a URL no cache can hold, so
it proves server-vs-cache in five seconds. That test was reached after a
Cloudflare purge and a settings change — wrong order, and it cost an hour.

**The public buy link is a decision, not a derived value, and it was just
exercised as one.** `TOKEN_ADDRESS` in `links.ts` is written out as a literal so
that repointing the lending contract cannot silently redirect "Buy $CB" at
whatever token the new deployment lends. On 2026-09-05 the two disagreed, that
was reported rather than resolved, and the owner then chose the new token
(`0xc0DF3f08…`). ⚠️ **The input currency moved with it: `inputCurrency=ETH`, a
literal, not an address.** The $CB pool is V4 and paired against NATIVE ETH, and
there is no WETH pool for it at any tier — so the old WETH input would open a
swap page the visitor cannot fund, which looks exactly like a working link.
`collateralBuyUrl` still defaults to WETH because every collateral so far has
been a V3 WETH pair; a V4 collateral needs `NATIVE_CURRENCY` and nothing will
report that it did not.

**Say what you did not verify.** `cykablyat.vip` is unreachable from the agent
sandbox (proxy 403). Local checks are not live checks; report the difference.
The chain, unlike the website, *is* reachable: `curl` the RPC and read the
contract before believing a manifest. Doing that is how we learned chain 4663 is
mainnet, that only one collateral token is whitelisted where the page listed
six, and that the lent token has answered three different things while the copy
said "$CB" throughout — `WN`, then `CB`, now `CAPYBOOST`. `Market.cbSymbol` is
read on every poll for exactly that reason.

**`next dev` is not this site, and a bug found there may not exist.** Buttons on
the borrow screen were dead on an iPhone and nowhere else. Nothing in the CSS or
markup explained it — no overlay, no `pointer-events`, no stuck `inert`, no
global touch handler. The tell was that `<a href>` links still worked while every
`onClick` did not, which is hydration failing rather than a layout fault. It was
dev-only: the meta CSP has no `'unsafe-eval'` and React's development build
requires `eval`, and dev over a LAN IP is not a secure context so
`navigator.clipboard` is undefined too — which is why the copy button failed on
the phone and worked on a desktop, where `localhost` *is* a secure context.
`npm run preview` serves the real `out/` with the real headers; test there before
believing any of it.

**The production bundle can carry syntax the phone cannot parse.** With no
`browserslist`, `next build` emitted a class static block into Next's own runtime
chunk — Safari only supports those from 16.4, and below that it is a *parse*
error, so the chunk dies and nothing hydrates. There is now a `browserslist` in
`package.json`; if it goes, this comes back silently on old iOS only.

**The lockfile must be written by the npm Cloudflare uses.** A deploy died on
`npm ci` with packages "missing from lock file". Cause: npm 11 locally, npm 10.9.2
on Pages, and they record optional and transitive deps differently. `npm install`
did not fix it — `npx npm@10.9.2 install` did. Verify with `npx npm@10.9.2 ci`,
which is the exact command that failed.

**A wallet's mobile link comes from a source you can check, or it is `null`.**
The handoffs that work were recovered from this repo's own git history (Trust,
Phantom, Coinbase) or are the documented standard form (MetaMask). Every one
reconstructed from search or convention failed on a real phone — OKX twice, the
second time landing the visitor on "Safari cannot open the page because the
address is invalid". Note an unhandled custom scheme errors *immediately and
modally*, so a timed fallback behind it never runs; and iOS registers a scheme
per-app at install time, so that error proves no app handles it and says nothing
about whether your path was right. Rabby, OKX, Uniswap and Rainbow are therefore
desktop-only, and WalletConnect is how a phone reaches them.

**Read the library before widening the CSP for it.** The WalletConnect picker
listed every wallet by name with no logo. The obvious guess — a missing image
host — was wrong. AppKit *fetches* image bytes through `connect-src` and renders
`URL.createObjectURL(blob)`, so `img-src` sees a `blob:` URL and never the host.
Forty seconds in `ApiController.js` beat any amount of guessing at hostnames.

**WalletConnect: chain 4663 goes in `optionalChains`, never `chains`.** A chain
in the required set is a condition of the session, and no wallet ships Robinhood
Chain — so every wallet refuses to pair, silently, and the picker's tiles do
nothing when tapped. That is the likeliest reading of why WalletConnect was torn
out of this repo over five commits before. The library is also loaded on demand,
not at startup: ~400 KB behind a click is the difference from the stack that made
the page slow to wake.

**Page 1 can spend money now.** The borrow screen signs real transactions
against `CBLending` on chain 4663. Two rules follow. Anything that changes an
amount is arithmetic on `bigint` — a `uint256` through a double silently loses
its low digits, which is why `exactAmount` exists beside `formatAmount` and why
"Max" uses the former. And every write simulates first, so the contract's own
revert reaches the visitor as a sentence instead of a paid-for failure; do not
replace that with a client-side guess at the limit.

**The protocol moved AGAIN on 2026-09-05, and this one is a FULL REDEPLOY with
a new $CB token.** `0xf99c7F27…` is the current CBLending, behind implementation
`0xCc959498…`, with `CBOracle` at `0x45b799AC…` and `CB` at `0xc0DF3f08…` — which
answers **CAPYBOOST**, not `CB`, and is not the old `0xab46accE…`. Only `WETH`
and `router` carry over, and both were read back rather than copied. There was no
upgrade path: the contract's own note says the storage layout changed with the
`PoolRef` fields, so `0x5Dd81006…` is simply a different deployment now rather
than a superseded one. Nothing survives the move — no position, no balance, no
approval.

**A pool is a STRUCT now, and that is the change that touches everything.** Both
AMMs are supported: `UniswapOracle.PoolRef` is `{ amm, v3Pool, v4Key }`, where V3
names a WETH-paired pool by address and V4 names a native-paired CBLaunch pool by
its whole `PoolKey`. So `cbPool()` and `collateralConfigs().pool` are no longer
addresses, `quoteTrailing` lost its `baseToken`/`quoteToken` pair (the pool
implies it), and `collateralConfigs` returns one struct where it used to return
four flat values. **This deployment's $CB pool is V4** — native/CAPYBOOST, 1%,
tick spacing 200, hook `0xFE3158bc…` — so the V4 branch is the live one, not the
theoretical one. Never rebuild a `PoolRef` from parts; read it and pass it whole.

**`poolFee` IS ZERO ON A V4 POOL AND ZERO IS NOT A FEE.** `collateralConfigs().poolFee`
and `cbPoolFee()` are the V3 router argument, which the contract validates as 0
on V4 because the real fee lives in the key. Pass them to the contract's own
quoting calls verbatim; use `poolFeeOf` in `abi.ts` for any arithmetic on this
side. Reading them as "the fee" tells the leverage sheet the buy is free, on the
one pool every position borrows through.

**The whole valuation family LEFT the lending contract for `CBOracle`.**
`maxCB`, `maxCBView`, `windowMaxCB`, `maxCollateralForExactOutput` and
`checkRisksView` are ABSENT from the implementation — checked by selector against
its bytecode — and live on the oracle under `(lending, cToken, …)` overloads that
fetch the context back with `IRiskContextSource(lending).riskContext(cToken)`.
`ltv` and `ltvView` stayed, because they take a position id. There are also
`(RiskContext, …)` overloads; do not use them, because assembling that struct by
hand is four reads to rebuild what the lending contract publishes in one.

**And the oracle is NOT a mirror any more, which reverses two deployments of
warnings.** CBLending calls it: `_riskOracle()` is what every gate runs through,
the address is set once at `initialize` with no setter, and it is read back off
the proxy. There is no second inlined copy left to drift.

**The whole pricing surface moved out of the lending contract, then a valuation
moved back in.** `quoteCollateralInWeth` and `quoteCBInWeth` went first; `ltvBps`
became `ltv`; then `conservativeLtvBps` — which returned a RATIO — was replaced by
`maxCB`, which returns a VALUE and leaves the ratio to the caller. Unit prices for
the ruler still come from `CBOracle.quoteTrailing`, and *which* of its four numbers
each leg takes is the rule, not a detail: collateral at the MINIMUM of
spot/5m/30m/2h, $CB debt at the MAXIMUM. Take the same number for both and the
ruler agrees with itself and disagrees with the gate.

**A ratio is a limit again, and the lens is gone with the checks it inverted.**
There were five checks and only the first was a ratio; there are three now, and
the executable-coverage quote that used to be its own non-linear gate is a LEG of
`maxCB` — which is the minimum of the trailing windows and what selling the whole
position would really raise. So the entire entry rule is
`debt <= maxCB(cToken, collateral) * MAX_LTV_BPS / BPS`, and a Max is that
multiplication rather than a contract call that runs the checks backwards.
`CBLendingLens` at `0x80458CDc…` is **stale, not merely redundant**: it still
answers in terms of `byCoverage` and `byGlobalDebt`, two limits this contract does
not have. No lens can beat the function the gate itself calls.

**Withdrawals are the one thing that still cannot be divided.** `maxCB`'s window
leg is `mulDiv` and inverts by proportion; its executable leg walks real ticks, is
concave, and has no arithmetic inverse at all. `maxCollateralForExactOutput` is
the contract's own inversion of it — "what must be SOLD to raise exactly this much
$CB" — and the collateral a position must keep is the larger of the two
inversions. Dividing anyway understates it, which hands somebody a withdrawal the
simulate then refuses.

**Two of the three checks are the contract's to answer, not the screen's.**
`CBOracle.checkRisksView(lending, cToken)` runs market stability and CB-pool depth
in the gate's own order and reverts with the reason; the site used to mirror both from
`quoteTrailing` and a liquidity floor. The mirror has now been wrong twice over —
the depth check stopped being a floor and became a *stability* test — so it was
deleted rather than rescaled. Deviation figures are still read, but only to put a
number in the sentence, never to decide whether to block.

**The depth check is not a floor and a floor could never have done its job.** The
accumulator sums `dt / L`, so the harmonic mean is violently asymmetric: over five
minutes a one-second spike UP from 1e20 to 1e30 moves the reading 0.3%, invisible
under any tolerance, while a one-second DIP moves it by a factor of thirty
million. Means ignore spikes and are dominated by dips. `minHistoricalLiquidity`
only ever stopped just-in-time liquidity *indirectly*, by demanding depth in the
first place; `historicalLiquidityDeviationBps` compares live↔5m↔30m↔2h instead,
and the LIVE leg is load-bearing because a spike younger than five minutes barely
registers in any of the means.

**`riskParamsSet()` was deleted and `riskParams()` reverting is what replaced
it.** An unconfigured deployment now reverts `RiskParamsUnset` from the getter
rather than handing back a struct of zeros — because those zeros read as "a
manager turned every optional check off" when the truth is "this does not work
yet", and the two want opposite responses. A `view` that reverts is ordinary here;
`eth_call` carries the data back and viem decodes it like any error.

**There is one LTV now, which closed a gap this file had written down.**
`liquidationLtv` and `isLiquidatable` are gone and `liquidate` was folded into
`closeUsingCollateral` (owner OR `LIQUIDATOR_ROLE`, and a liquidator is paid
nothing). The keeper's trigger uses the same division `ltv` reports, so the
colour, the risk word and the 90 mark on every ruler are finally computed from the
ratio that actually decides liquidation. `health.ts` keeping ONE risk scale — which
the handover note in `public/design/` insisted on — is why nothing on the screen
had to move.

**The two all-or-nothing checks are still conditions, not numbers.** Market
stability and CB-pool depth refuse one wei as readily as a million, so they are
things to state up front rather than amounts to shrink against — which is what
makes "can I open at all" a well-posed question with no amount in it, and why
`checkRisksView` takes no amount. Passing them is necessary and not sufficient.

**The oracle's failure mode changed, so the old explanation is now wrong advice.**
The previous `TwapOracle` rejected any observation older than a quarter of its
window, which is why a quiet pool killed the site and why somebody once traded a
pool three times to no effect. `UniswapOracle` anchors every window at the pool's
*last observation*, so staleness is irrelevant — a pool nobody has touched for a
day prices perfectly. What it needs is that the buffer SPAN two hours.
`StaleOracle`, `DegradedOracle`, `ZeroWindow` were deleted from the ABI rather
than left behind, because an error decoder for a revert that can no longer happen
is a sentence the site is ready to tell somebody about a mechanism the contract
does not have.

**The same failure now arrives in two completely different spellings, and testing
one proves nothing about the other.** "This pool has less history than the
two-hour window needs" is a bare *string* revert `OLD` from Uniswap's own
`observe` on V3 — no ABI entry can decode it, matched on `reason` — and a typed
`TargetPredatesPool` from the CBLaunch hook on V4. The V4 side has three more:
`ObservationsUnavailable` (nothing recorded yet), `HistoryUnreliable(brokenAt)` (a
gap in the recording the window crosses), and `LiquidityHistoryUnavailable`, which
is the DEPTH check refusing a V4 pool left open to outside liquidity — prices keep
working and borrowing does not. `priceGapOf` and `gateOf` in `protocol.ts` catch
both families; catching one looks fixed while half the pools say nothing.

**Anchoring makes "trade it" worse than useless as advice, and this is the third
time that has needed writing down.** The 2h window starts at the pool's last
observation and reaches two hours further back, so a pool last traded five hours
ago needs seven hours of recorded history. A trade moves the anchor forward and
therefore reaches back further still. **The $CB pool on the current deployment is
in exactly this state right now**: `lastObservationAge` ~18,900s and
`quoteTrailing` reverting `TargetPredatesPool`. Only age fixes it.

**`TooMuchRequested(needed, max)` is the V4 twin of the string "Too much
requested".** SwapRouter02 predates custom errors and reverts with text on a V3
leg; `UniswapSwapper` raises a typed error on a V4 leg. Since the $CB pool is V4,
this is the shape a levered open takes when the buy costs more than `maxDebtCB` —
the single most likely way a leverage transaction fails here — and unlike the
string it carries both figures. ⚠️ Its units are whichever token the failing leg
was SELLING: $CB for a levered open, the COLLATERAL for a close. That is why
`describeBorrowError` prints the numbers and `describeCloseError` deliberately
does not.

**Read it before believing any of it, including this. Live, configured and
usable are three claims and TODAY ONLY THE FIRST HOLDS.** Read off
`0xf99c7F27…` at block ~55,298,363, not assumed: `riskParams()` REVERTS
`RiskParamsUnset`, so `setRiskParams` has never run and every open, borrow and
withdrawal fails closed; `collateralTokens()` is EMPTY; `availableCB()` is 0 and
`nextPositionId()` is 1, so not one position has ever been opened against it.
Constants read fine — `MAX_LTV_BPS` 8000, `LIQ_THRESHOLD_BPS` 9000,
`MIN/MAX_LEVERAGE_BPS` 10001/45000, `MAX_POSITION_DEBT_BPS` 2000, not paused.
The screen already says each condition in its own words, which is the whole
reason it was built that way. ⚠️ Because nothing is configured, **the `…View`
twins could not be checked against their non-view counterparts** the way the
previous deployment's pair were, and no borrow, withdrawal or levered open on
this deployment has been exercised end to end by anybody. Those are unverified
claims, not verified ones.

**`Error` is not an error name.** The formatter printed "The contract refused
this: Error." because viem calls the standard `Error(string)` revert — every
`require(cond, "message")` — `errorName: "Error"`, with the actual message in the
arguments. The `default:` branch matched that first and threw the message away,
and because it returned early it also made the `OLD` check sitting after the
switch **unreachable**: a whole branch that read correctly and had never once
run. Uniswap's pool, `TransferHelper` and SwapRouter02 all predate custom errors
and still revert with short strings, so this is not a rare path — `Too little
received` is a levered open whose fill came in under its floor, the single most
likely way a leverage transaction fails. `describeStringRevert` in `protocol.ts`
is the table; anything unlisted quotes the string, which a visitor can at least
search for. When adding a `default:` that returns, check what it now shadows.

**Leverage: the selector is not enough any more, check the ARGUMENT.**
`openLeveragedPosition` is still `f8f6e558`, still four arguments — and its fourth
one reversed meaning on 2026-08-28, from `minCollateralOut` (a minimum of
collateral) to `maxDebtCB` (a maximum of $CB). Both are `uint256`, so the
selector, the ABI and the type system all accept the stale one, and the two are
denominated in different tokens ~5000x apart on this pair. A caller that kept the
old number reverts `Too much requested` every single time. `leverageSupport()`
reads the live bytecode and proves the call *shape*; only the simulate in
`openLeveragedSteps` catches the argument.

**The buy is exact-OUTPUT, so the cost lands on the DEBT.** The old shape borrowed
a fixed amount, spent it all and booked whatever arrived, which put the cost on
the collateral and opened a requested 4.5x at 4.430x. The position now holds
EXACTLY `L` seeds and owes whatever the buy charged, so it rests at
`(L-1)(1+c)/L`, not `(L-1)/L`. Both formulas look right and they disagree by
enough to offer a multiple that reverts.

**Size the ceiling from a QUOTE, never from the oracle plus the fees.** Slippage
is the caller's — `maxSlippageBps` is gone and is not coming back — and the
tempting way to build the ceiling is to price `(L-1)` seeds off the oracle and add
the two pool fees. Measured on the previous deployment that landed ~6.5 percentage
points short, because price impact on a shallow memecoin pool is several times the
fees. Every levered open sized that way reverts, on every attempt, for a reason
nothing on screen would explain.

**The hand-built Uniswap V3 path is gone and could not have survived.** `swap.ts`
used to pack `cToken | collFee | WETH | cbFee | CB` and ask a QuoterV2 directly,
because the contract quoted the levered buy internally and never published it. A
V4 pool has no path at all — it is addressed by a `PoolKey` through a different
quoter — so on this deployment that call could not be made. `CBOracle.hopExactOutput`
is the contract's own hop, dispatching on the AMM, and it is exactly what
`_buyCollateral` calls to plan the same swap. Two calls in the contract's order:
the ETH the collateral costs (collateral pool, `tokenToWeth: false`), then the CB
that much ETH costs (CB pool, `tokenToWeth: true`). ⚠️ `tokenToWeth` is the
direction of the SWAP, not the quote — the V3 path is reversed for exact-output
and the V4 `zeroForOne` is negated, so a flipped flag quotes the opposite trade
and returns a plausible number. ⚠️ It needs `riskParams()`, which reverts while
nothing is configured, so the fee-only fallback is reached far more often now.

**`MAX_LEVERAGE_BPS` is 45_000 and the reachable ceiling is far below it.**
⚠️ The figures below were measured against the PREVIOUS deployment's pools
(4x at 78.8% clearing, 4.5x at 81.7% reverting `LtvTooHigh`) and nothing has been
whitelisted on this one, so they are the shape of the answer and not the answer. The cap is a
contract bound; the reachable ceiling is a property of whatever pools are
whitelisted, so the sheet warns from the live projection rather than the bound —
and feeding it the pool fees instead of the quote shows 4.5x at a comfortable
79.4%, which is exactly the number that would offer a button that cannot work.
Mind the direction of the risk: the collateral is fixed at `L` seeds now, so a
loose ceiling does not buy less collateral, it buys the same collateral for more
debt — pushing the real LTV up into the 80% check, which unwinds everything for
gas.

**Hiding beat deleting, and this is the proof.** For the one implementation where
leverage was absent, `SHOW_LEVERAGE` in `ProtocolSection.tsx` hid the row and the
sheet and nothing else changed; when the function returned, flipping it back plus
the new signature was the whole of the work. The alternative had already been paid
for once - the round-by-round `openPositionLoop` UI was written and thrown away
when the contract replaced it with a single swap.

**The borrow screen does not fit on a phone, and did not before this work either.**
Measured: 792px in a 568px viewport on an iPhone SE, 824px in 812px on an
iPhone X. `npm run audit` reports it as FIT/BOTTOM failures on
"Lock memes.Borrow $CB." at 20-odd viewports; the eight story screens are clean.
It is a pre-existing overflow on the panel that grew the most functionality, not a
regression - confirmed by stashing and re-measuring the same viewports. Anything
added to that panel should be measured against those numbers, not against zero.

## Facts that are settled

- 1,000,000,000 $CB · fair launch · no presale · no team allocation
- Treasury holds 50%, stated on screen 04 as contract-locked
- Copy says "memecoin", never a specific ticker. Artwork may show real coins.
- Robinhood Chain memecoins only

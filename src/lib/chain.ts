/**
 * The chain, the deployment, and the read-only client.
 *
 * Reads go over `RPC_URL` rather than through the visitor's wallet, so the
 * borrow screen shows the real collateral list, the real inventory and real
 * prices to someone who has not connected anything — and so a wallet that is
 * pointed at the wrong network still renders a correct page underneath the
 * "switch network" prompt. Writes are the only thing that need a wallet.
 *
 * Addresses are the deployed proxy, not the implementation. `IMPLEMENTATION` is
 * recorded for reference only and must never be called: this contract is UUPS,
 * its state lives in the proxy, and calling the implementation directly reads
 * zeroes.
 */

import { createPublicClient, defineChain, http, type Address } from "viem";
import { EXPLORER_ORIGIN, RPC_URL } from "./rpc";

export const robinhoodChain = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "Blockscout", url: EXPLORER_ORIGIN } },
  // Multicall3 at its canonical, deterministic address — the same one viem's own
  // chain registry records for Robinhood Chain, so it is genuinely deployed here.
  // Registering it is what lets `batch: { multicall: true }` on the client below
  // fold the borrow screen's ~three-dozen per-refresh reads into a couple of
  // eth_calls, which is the difference a visitor far from the one RPC endpoint
  // actually feels.
  contracts: {
    multicall3: { address: "0xca11bde05977b3631167028862be2a173976ca11" },
  },
});

/**
 * Deployment manifest for chain 4663.
 *
 * ⚠️ **EVERYTHING MOVED ON 2026-09-05 — THE LENDING PROXY, THE ORACLE AND THE
 * LENT TOKEN ITSELF.** This is a full redeploy rather than an upgrade: the
 * contract's own note says the storage layout changed with the `PoolRef` fields,
 * so there was no upgrade path and the previous proxy at `0x5Dd81006…` is simply
 * a different deployment now. Only `WETH` and `router` carry over, and both were
 * read back rather than copied.
 *
 * ⚠️ **`$CB` IS A NEW TOKEN AT A NEW ADDRESS AND IT ANSWERS `CAPYBOOST`.** The
 * old one at `0xab46accE…` is not this one. Nothing on the site holds a $CB
 * balance across the move, and a wallet that approved the old lending contract
 * has approved nothing here. `Market.cbSymbol` exists to make exactly this
 * visible — it has now caught three different answers (`WN`, `CB`, `CAPYBOOST`)
 * where the copy says "$CB" throughout.
 *
 * ⚠️ **THE BIG SHAPE CHANGE: A POOL IS A STRUCT NOW, NOT AN ADDRESS.** Both
 * AMMs are supported — `UniswapOracle.PoolRef` is `{ amm, v3Pool, v4Key }`,
 * where V3 names a WETH-paired pool by address and V4 names a native-paired
 * CBLaunch pool by its whole `PoolKey`. Every pricing read takes one of these,
 * so `cbPool` is deliberately ABSENT from this manifest: there is no address to
 * write down, and half a `PoolRef` in a constant is the drift this file keeps
 * being rewritten over. `loadMarket` reads `cbPool()` off the lending contract
 * and hands the struct straight to the oracle.
 *
 * The CB pool on THIS deployment is V4: native/CAPYBOOST, 1% fee, tick spacing
 * 200, behind the CBLaunch hook at `0xFE3158bc…`. Read, not assumed.
 *
 * ⚠️ **THE WHOLE VALUATION FAMILY LEFT THE LENDING CONTRACT.** `maxCB`,
 * `maxCBView`, `windowMaxCB`, `maxCollateralForExactOutput` and `checkRisksView`
 * are all gone from the implementation — checked by selector against its
 * bytecode, not inferred from the source — and live on `CBOracle` under
 * `(lending, cToken, …)` overloads that fetch the context back off the lending
 * contract. `ltv` and `ltvView` stayed, because they take a position id.
 *
 * That makes the oracle load-bearing rather than a mirror, which is the reverse
 * of what this file said for the last two deployments. CBLending CALLS it now:
 * `_riskOracle()` is what every gate runs through, and `oracle` is set once at
 * `initialize` with no setter. So the address here is read back off the proxy
 * and the two cannot disagree — the old warning about a mirror compiled from a
 * different commit no longer applies, because there is no second copy.
 *
 * ⚠️ **`lens` IS STILL GONE AND STILL NOT COMING BACK.** `CBLendingLens` at
 * `0x80458CDc…` answers in terms of `byCoverage` and `byGlobalDebt`, two limits
 * this contract does not have. The entry rule is one division against a number
 * the contract hands out — `debt <= maxCB * MAX_LTV_BPS / BPS` — so a lens
 * cannot beat the function the gate itself calls.
 *
 * ⚠️ **LIVE, CONFIGURED AND USABLE ARE THREE CLAIMS AND ONLY THE FIRST HOLDS
 * TODAY.** Read at block ~55,298,363, not assumed:
 *   - `riskParams()` REVERTS `RiskParamsUnset` — `setRiskParams` has never run,
 *     so every open, borrow and withdrawal fails closed. The screen says so in
 *     words; see `Market.configured`.
 *   - `collateralTokens()` is EMPTY. There is nothing to lend against yet.
 *   - `availableCB()` is 0 and `nextPositionId()` is 1 — no inventory, and not
 *     one position has ever been opened against this proxy.
 *   - `paused()` false, `MAX_LTV_BPS` 8000, `LIQ_THRESHOLD_BPS` 9000,
 *     `MIN/MAX_LEVERAGE_BPS` 10001/45000, `MAX_POSITION_DEBT_BPS` 2000.
 *
 * ⚠️ **AND THE CB POOL CANNOT BE PRICED YET EITHER**, which is a separate
 * problem from the unset parameters and will outlast fixing them.
 * `quoteTrailing` on it reverts `TargetPredatesPool` (`0x5f0414bf`): its last
 * observation is ~5.2 hours old and the 2h window anchored there reaches back
 * ~7.2 hours, which is before the pool existed. On V3, `OLD` clears with time
 * (or `increaseObservationCardinalityNext`). On V4, `TargetPredatesPool` does
 * NOT clear with time alone — the window is anchored at the pool's last
 * observation, so without a trade the anchor is fixed and waiting changes
 * nothing. A trade moves the anchor forward, then time lets the span grow.
 * ⚠️ Derived from the prose and numbers in this file, not from bytecode (RPC
 * blocked at the sandbox proxy).
 *
 * `deployBlock` is deliberately absent. The manifest did not supply one, and a
 * stale block number is worse than none: the only thing that would read it is a
 * log replay, which would silently start after the history it was meant to find.
 */
export const DEPLOYMENT = {
  chainId: 4663,
  lending: "0xf99c7F2730092513833a7415dfDAcDCB307C0Ea8" as Address,
  /**
   * CBOracle — the pricing and risk engine the lending contract itself calls.
   *
   * ⚠️ NOT A MIRROR ANY MORE. Read back off `CBLending.oracle()` rather than
   * copied from the deploy log, which is the only form of this value worth
   * having: it is set once at `initialize` and has no setter, precisely so that
   * a swappable oracle address cannot hand its holder the protocol's pricing.
   */
  oracle: "0x45b799AC7740e01F05D3c387D3AB9f52E4Cb9B70" as Address,
  /** ⚠️ A NEW TOKEN, not the old `0xab46accE…`. Answers `CAPYBOOST`, 18 dp. */
  cb: "0xc0DF3f08d055adec33aC9F98cF03450Fd8999B52" as Address,
  weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73" as Address,
  router: "0xCaf681a66D020601342297493863E78C959E5cb2" as Address,
} as const;

/**
 * Reference only. Never call this — see the note at the top of the file.
 *
 * Read back off the proxy's EIP-1967 slot rather than copied from a deploy log,
 * which is the only way this value is worth having. Six entries here have gone
 * stale that way already (`0x914c1a84…`, `0x150146df…`, `0x17237d84…`,
 * `0xa3e7817b…`, `0xc5749d32…`, `0x1adb6344…`), and one of those staled twice
 * on a proxy this file was not even watching.
 *
 * What it carries, checked by selector against its own bytecode rather than
 * against the source. PRESENT: `collateralConfigs`, `cbPool`, `riskContext`,
 * `riskParams`, `ltv`, `ltvView`, `activePositions`, and the four-argument
 * `openLeveragedPosition` (`f8f6e558`, unchanged). ABSENT, and this is the part
 * that matters: `maxCB(address,uint256)`, `maxCBView`, `windowMaxCB`,
 * `checkRisksView(address)` and `maxCollateralForExactOutput(address,uint256)`
 * are all gone — they moved to `CBOracle` with a `lending` argument in front.
 * Calling the old shapes here is the failure this repo keeps meeting: a proxy
 * accepts a call to a selector its implementation lacks and reverts with EMPTY
 * data, so nothing on screen names the problem.
 */
export const IMPLEMENTATION = "0xCc9594987839Ca351fE568DafCccD4d5d44A02Eb" as Address;

export const publicClient = createPublicClient({
  chain: robinhoodChain,
  transport: http(RPC_URL),
  // Every read on the borrow screen goes through this client, and there are many
  // in one tick — the whole collateral list, prices and configs. With multicall3
  // registered above, viem aggregates all the `readContract` calls fired in the
  // same tick into a single `eth_call`, so ~36 round-trips become ~3–4. This is
  // the standard way EVM apps read bulk state; nothing in `protocol.ts` changes.
  batch: { multicall: true },
});

export const txUrl = (hash: string) => `${EXPLORER_ORIGIN}/tx/${hash}`;

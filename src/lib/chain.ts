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
 * ⚠️ **THE PROXY MOVED AGAIN ON 2026-08-28, AND THE OLD ONE WAS NOT LEFT
 * RUNNING — IT WAS SWITCHED OFF.** `0xcC1078db…`, the address this file carried
 * until now, still exists and still answers `eth_call`, but its ERC-1967 slot was
 * repointed at `0xe3B37Ef5…`: 2.8 KB carrying nothing but the UUPS and
 * AccessControl surface. Every lending call against it — `MAX_LTV_BPS`,
 * `availableCB`, `collateralTokens`, `paused` — now reverts with EMPTY data.
 *
 * That failure mode is the one worth remembering: a proxy accepts a call to a
 * selector its implementation does not have and reverts with nothing to decode,
 * so a site left on the old address does not show an error naming the problem.
 * It shows a page where every read failed for no stated reason. This is the
 * third time that shape has bitten this repo and the first time it was caused by
 * a deliberate decommission rather than a rename.
 *
 * Two helper contracts join the lending proxy, both READ-ONLY MIRRORS rather
 * than parts of the protocol — CBLending does not call either and never will:
 *
 * - `oracle` (CBOracle) is the only way to read `UniswapOracle` at all. That
 *   library is `internal`, so it inlines into CBLending and has no address of
 *   its own. Unit prices for the ruler and the WETH sub-lines come from here.
 *   Verified still serving: `quoteTrailing`, `minTrailingLiquidity`,
 *   `trailingLiquidity` and `lastObservationAge` are all present in its code.
 * - `viewQuoter` is NOT in this manifest, deliberately. It is a field of
 *   `riskParams()` and is read from there — see `RiskParams.viewQuoter`. Writing
 *   it down here would be a second copy of a value the contract already
 *   publishes, and the one that goes stale.
 *
 * ⚠️ **`lens` IS GONE, AND IT IS NOT COMING BACK.** `CBLendingLens` existed for
 * one reason: sizing a borrow needed the risk checks run backwards, because the
 * executable-coverage check was a SEPARATE, non-linear gate that nothing on the
 * client could compute. That check no longer stands beside the ratio — it is a
 * leg of `maxCB`, which is the single valuation the gate itself divides against.
 * So the borrow ceiling is now plain arithmetic on a number the contract hands
 * out: `maxCB * MAX_LTV_BPS / BPS`. No lens can be more accurate than the
 * function the gate actually calls, and one compiled from a different commit is
 * strictly worse — the old one at `0x80458CDc…` still has code and still answers
 * in terms of `byCoverage` and `byGlobalDebt`, two limits this contract does not
 * have. `src/lib/protocol.ts` does the arithmetic instead.
 *
 * Verified by reading the chain rather than trusting the manifest, which is what
 * this file exists for. Read off the NEW proxy at block ~48,395,588: `CB()`,
 * `WETH()`, `router()` and `cbPool()` answer the same four addresses the
 * previous deployment used, so those carry over and are recorded here as read,
 * not as copied. `cbPoolFee()` 10000, MAX_LTV_BPS 8000, LIQ_THRESHOLD_BPS 9000,
 * MAX_LEVERAGE_BPS 45000, not paused.
 *
 * ⚠️ **AND THIS ONE IS ACTUALLY USABLE, WHICH THE LAST ONE NEVER WAS.** The
 * three admin acts that stood between the previous manifest and a working borrow
 * have all been performed: `riskParams()` returns configured with all three
 * optional checks ON (10% deviation tolerance on both price and depth) and a
 * `viewQuoter` set, so the `…View` readings work; `collateralTokens()` holds one
 * token, CASHCAT at `0x020bfC65…` against a 1% pool, enabled, 1e18 minimum; and
 * `availableCB()` is 20,000,000 $CB. `nextPositionId()` is 3 with no positions
 * open, so two have already been opened and closed against it. Live, configured
 * and usable were three claims on the last deployment and are one on this.
 *
 * `deployBlock` is deliberately absent. The manifest did not supply one, and a
 * stale block number is worse than none: the only thing that would read it is a
 * log replay, which would silently start after the history it was meant to find.
 */
export const DEPLOYMENT = {
  chainId: 4663,
  lending: "0x5Dd810065C7E0CdC53d0113281eC001B18811B90" as Address,
  /** CBOracle — the only readable surface onto `UniswapOracle`. See above. */
  oracle: "0xF8Ed6455531F8d25A7a6eA6046C68693f4e11D62" as Address,
  cb: "0xab46accEb52C3aBc3E891C17734CD0d09d9D38c9" as Address,
  weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73" as Address,
  cbPool: "0x3Ad2640Aa2a81d82117c8142BA82d45FfE8308b3" as Address,
  router: "0xCaf681a66D020601342297493863E78C959E5cb2" as Address,
} as const;

/**
 * Reference only. Never call this — see the note at the top of the file.
 *
 * Read back off the proxy's EIP-1967 slot rather than copied from a deploy log,
 * which is the only way this value is worth having. Four entries here have gone
 * stale that way already (`0x914c1a84…`, `0x150146df…`, `0x17237d84…`,
 * `0xa3e7817b…` then `0xc5749d32…`), and one of those staled twice on a proxy
 * this file was not even watching.
 *
 * This implementation was deployed and upgraded into on 2026-08-28, ~80 minutes
 * after the proxy itself — so the proxy's FIRST implementation, `0xfabFfDE2…`,
 * was already superseded before this file ever pointed at it. Nothing in the
 * site reads this constant at runtime for exactly that reason.
 *
 * What it carries, checked by selector against its own bytecode rather than
 * against the source: `maxCB`, `maxCBView`, `windowMaxCB`, the six
 * `maxCB…ForExact…` quoting functions, `ltv`, `ltvView`, `checkRisksView`,
 * `riskParams`, `setLiquidator` and the four-argument `openLeveragedPosition`
 * (`f8f6e558`) are all PRESENT. `riskParamsSet`, `conservativeLtvBps`,
 * `liquidationLtv`, `isLiquidatable` and both arities of `liquidate` are
 * ABSENT — the first four were replaced by the functions above, and `liquidate`
 * was folded into `closeUsingCollateral`, which is now gated on owner OR
 * `LIQUIDATOR_ROLE` rather than being a second entry point.
 */
export const IMPLEMENTATION = "0x1adb634412b9d267d8d3534a5ce242caef1d2094" as Address;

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

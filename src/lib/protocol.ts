"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BaseError,
  ContractFunctionRevertedError,
  UserRejectedRequestError,
  formatUnits,
  parseUnits,
  type Address,
} from "viem";
import { erc20Abi, lendingAbi, oracleAbi, poolFeeOf, type PoolRef } from "./abi";
import { DEPLOYMENT, publicClient } from "./chain";
import { coinColour, rosterEntry, rosterIndex } from "@/components/protocol/tokens";
import { MAX_LTV, SAFETY_BPS } from "./health";

/**
 * Everything the borrow screen reads from CBLending, and the arithmetic that
 * turns a ratio on a ruler into an amount the contract will accept.
 *
 * The screen holds no list of coins, no price and no inventory figure of its
 * own. `collateralTokens()` is the roster and `collateralConfigs()` says which of
 * them may still be borrowed against.
 *
 * ⚠️ **THE PRICE SOURCE MOVED, AND IT IS NOT A RENAME.** `quoteCollateralInWeth`
 * and `quoteCBInWeth` are gone from the lending contract. Prices now come from
 * `CBOracle.quoteTrailing`, and the important part is WHICH of the four numbers
 * it returns each leg takes: collateral is valued at the MINIMUM of
 * spot / 5m / 30m / 2h and CB debt at the MAXIMUM, because that is exactly what
 * `windowMaxCB` does. Take the same number for both and the ruler agrees with
 * itself and disagrees with the gate.
 *
 * The reason a unit price still works is unchanged: `quoteAtTick` is a `mulDiv`
 * and so linear in the amount, so one price per coin per poll scales to any
 * amount locally, and the ruler moves without an RPC call per pixel.
 *
 * ⚠️ **THE RATIO IS THE WHOLE AMOUNT-SHAPED RULE AGAIN, AND THE UNIT PRICES ARE
 * STILL NOT IT.** There are three checks. Two — market stability and CB-pool
 * depth — are all-or-nothing: they refuse every amount including one wei, so they
 * are conditions rather than limits, and `checkRisksView` is the contract's own
 * answer to them. The third is the ratio, and its valuation is `maxCB`: the
 * MINIMUM of the trailing windows and what selling the whole position would
 * executably raise, fees and price impact included.
 *
 * So the unit prices below mirror only the FIRST of those two legs. They are
 * linear and therefore cheap enough to redraw a ruler with; the executable leg is
 * concave and can bind under them. That is the whole division of labour on this
 * screen: `ltvPercentFor` and `borrowForLtv` DRAW, `useBorrowLimit` — which asks
 * the contract for `maxCB` — SIZES, and the simulate before the write settles it.
 */

/**
 * Why a pool cannot be priced, when it cannot.
 *
 * Three reasons, and they are not interchangeable — they were one vague sentence
 * before and it cost somebody a morning of trading a pool that was never going
 * to help.
 *
 * `history` is the pool's observation buffer not reaching two hours past its
 * anchor. It is the ONLY one a trade can eventually fix, and only by growing the
 * buffer's span, which takes time rather than volume — the remedy is
 * `increaseObservationCardinalityNext` plus hours of waiting, not a swap.
 * `uninitialised` is a pool that was never initialised at all. `unavailable` is
 * anything else, and is deliberately not described any further than that.
 *
 * ⚠️ Note what is NOT here any more: staleness. The old oracle rejected any
 * observation older than a quarter of its window, so a quiet pool killed every
 * borrow on the site and the screen carried a whole explanation of it.
 * `UniswapOracle` anchors its windows AT the pool's last observation, so the
 * gap between that observation and now is excluded rather than extrapolated —
 * a pool nobody has traded for a day prices exactly as well as a busy one. Every
 * sentence about "the pool has gone quiet" was deleted with the mechanism.
 */
export type PriceGap = "history" | "uninitialised" | "unavailable";

/**
 * How far a pool's four price windows have drifted apart, against the tolerance
 * check 2 enforces.
 *
 * The contract compares `spot ↔ 5m`, `5m ↔ 30m` and `30m ↔ 2h`, each as a
 * fraction of the LONGER window of the pair, and refuses if any one exceeds
 * `maxDeviationBps`. `worstBps` is the largest of the three, so `worstBps >
 * maxBps` is precisely the condition that raises `MarketUnstable`.
 *
 * Computed on this side rather than waited for, because check 2 is
 * all-or-nothing: it refuses every amount including one wei, so there is no
 * number for a form to offer and the only useful thing a screen can do is say so
 * before the visitor fills anything in. It is a mirror of the rule and carries a
 * mirror's caveat — the contract's answer at its own block is the one that
 * counts, and the simulate is still what proves it.
 */
export type Stability = {
  /**
   * The widest of the three adjacent gaps, in basis points.
   *
   * ⚠️ CAN BE `Infinity`, and that is the fail-closed answer rather than a bug: a
   * window that prices to zero cannot be a denominator, and a non-zero value
   * against it is an infinite deviation — which is exactly what the contract's
   * own `_deviationBps` returns for it. Anything rendering this must say a word
   * rather than a number in that case; `formatDeviation` is that.
   */
  worstBps: number;
  maxBps: number;
};

/**
 * A deviation as a percentage, or a word when it is not a number.
 *
 * `Infinity` reaches here whenever a price window came back as zero, and
 * "Infinity%" in a sentence about a memecoin's price is worse than no figure at
 * all — it reads as a rendering fault, which is the one reading that makes a
 * visitor distrust the rest of the page.
 */
export const formatDeviation = (bps: number) =>
  Number.isFinite(bps) ? `${(bps / 100).toFixed(1)}%` : "an unreadable amount";

/**
 * The four tunable limits and the four switches, as read.
 *
 * Carried whole rather than picked apart because which checks are RUNNING
 * decides which of this screen's warnings mean anything: a deployment with
 * `marketStabilityEnabled` off cannot raise `MarketUnstable` however far the
 * windows have diverged, and showing that warning anyway would be inventing a
 * refusal. Check 1 has no switch and is always on.
 */
export type RiskParams = {
  /** Forced true by the setter, so it can only read false on a deployment
      nobody has configured. `riskParams()` reverts in that case rather than
      returning zeros, which is why `riskParamsSet()` could be deleted. */
  isConfigured: boolean;
  /** The GATE's quoter, reached by CALL. */
  quoter: Address;
  /** The READINGS' quoter, reached by STATICCALL — a different contract, and
      what every `…View` twin depends on. Optional; `0x0` means the `View`
      readings revert while everything else works. */
  viewQuoter: Address;
  marketStabilityEnabled: boolean;
  maxDeviationBps: number;
  liquidationCoverageEnabled: boolean;
  historicalLiquidityEnabled: boolean;
  /** ⚠️ Replaced `minHistoricalLiquidity`, a FLOOR, and asks a different
      question: not "is the pool deep enough" but "is its depth stable". Not
      capped at 100% the way `maxDeviationBps` is — liquidity doubling IS
      10_000 bps, which is a policy rather than a mistake. */
  historicalLiquidityDeviationBps: number;
  /**
   * The quoter every V4 hop uses, gate and `…View` readings alike — one contract
   * where V3 needs two, because a `ViewQuoterV4` is already `view`.
   *
   * ⚠️ **NEW, AND ON THIS DEPLOYMENT IT IS THE ONE THAT MATTERS.** The CB pool
   * is V4, so every quote either leg of `maxCB` makes on it goes through here and
   * `viewQuoter` is not consulted at all. A deployment with `viewQuoter` set and
   * this one zero has working V3 readings and no CB leg.
   */
  quoterV4: Address;
};

/**
 * What `checkRisksView` said, decoded.
 *
 * ⚠️ **THIS REPLACED THE SCREEN'S OWN MIRROR OF CHECKS 2 AND 3, and that is the
 * substantive change.** The page used to recompute both from `quoteTrailing` and
 * a liquidity floor and compare them against the parameters itself — a mirror
 * that agreed with the gate only by construction, and only for as long as
 * nobody changed the gate. Somebody did: the depth check stopped being a floor
 * and became a stability test, so the old mirror would now be answering a
 * question the contract no longer asks, in the confident voice of a blocker.
 *
 * One `eth_call` per coin runs the real checks in the real order, and the FIRST
 * failure it reports is the first one a borrow would hit. The deviation figures
 * are still read separately from the oracle, but only to put a NUMBER in the
 * sentence — never to decide whether to block.
 *
 * `ok` is necessary and not sufficient: these two checks are all-or-nothing and
 * say nothing about any amount. The LTV rule and the inventory limits are
 * outside them.
 */
export type RiskGate =
  | { kind: "ok" }
  /** A price is moving abnormally on one of the two pools. Clears on its own. */
  | { kind: "marketUnstable" }
  /** The $CB pool's DEPTH is moving abnormally — `LiquidityUnstable`. Nothing
      the borrower can act on at any size, and it also clears on its own. */
  | { kind: "liquidityUnstable" }
  /**
   * The $CB pool's depth cannot be READ at all, so the depth check fails closed
   * — `LiquidityHistoryUnavailable`, a V4 pool left open to outside liquidity.
   *
   * ⚠️ **ITS OWN KIND RATHER THAN FOLDED INTO `history`, WHICH IS WHERE IT
   * NEARLY WENT.** Both are "a pool cannot answer", so the mapping is tempting
   * and the sentence it inherits is wrong in the specific way this repo keeps
   * deleting copy over: `history` says an admin must grow the observation
   * buffer and then wait, and neither half applies. Nothing is missing from the
   * buffer, waiting changes nothing, and the fix is closing the pool's
   * liquidity. Prices keep working throughout; only borrowing stops.
   */
  | { kind: "depthUnreadable" }
  /** A pool cannot serve the two-hour read at all. An operator problem — grow
      the observation buffer and wait — not a market one, and emphatically not
      something trading fixes. */
  | { kind: "history" }
  | { kind: "uninitialised" }
  /** `setRiskParams` has never run. Nothing works. */
  | { kind: "unconfigured" }
  | { kind: "unavailable" };

export type CollateralToken = {
  address: Address;
  /** The roster's ticker where there is one, otherwise the token's own. */
  symbol: string;
  /** What `symbol()` actually returned. Recorded, not displayed. */
  onChainSymbol: string;
  name: string;
  decimals: number;
  /** Gates opening and borrowing only. A disabled token still appears, because
      repaying and adding collateral against it must stay reachable. */
  enabled: boolean;
  minCollateral: bigint;
  /**
   * The pool that prices this coin and is the first hop of every swap against
   * it. From `collateralConfigs`, so the pool the screen prices against and the
   * pool the contract routes through are one.
   *
   * ⚠️ **A STRUCT, NOT AN ADDRESS.** It names a Uniswap V3 pool by address or a
   * V4 CBLaunch pool by its whole `PoolKey`, and it is passed to the oracle
   * whole — never rebuilt from parts, and never read for "the pool address",
   * which does not exist on a V4 ref.
   */
  pool: PoolRef;
  /**
   * The fee tier that actually applies, in hundredths of a bip.
   *
   * ⚠️ Computed with `poolFeeOf`, NOT taken from `collateralConfigs().poolFee` —
   * that field is the V3 router argument and is 0 on a V4 pool, which would
   * price the swap as free.
   */
  poolFee: number;
  /**
   * What one whole token is worth in WETH wei — at the oracle's MINIMUM of
   * spot / 5m / 30m / 2h, because this is collateral and collateral is valued at
   * the worst plausible reading of the last two hours.
   *
   * Carried on the token so every row can price itself without another read.
   * Zero means "unknown", never "worthless"; `priceGap` says why.
   */
  unitWeth: bigint;
  /** Why `unitWeth` is zero, when it is. */
  priceGap?: PriceGap;
  /** Check 2's deviation figure on this coin's own pool, for the SENTENCE. See
      `Market.cbUnstable` — the blocking decision is `gate`, never this. */
  unstable?: Stability;
  /**
   * What `checkRisksView` said for this coin — the two market-wide checks, run
   * by the contract rather than mirrored here. See `RiskGate`.
   *
   * Per coin even though one of the two checks is protocol-wide, because the
   * call takes a cToken and prices that coin's pool alongside the CB pool. So a
   * `marketUnstable` here can be either pool's fault and the remedy differs —
   * which is why the sentence pairs it with `unstable` / `Market.cbUnstable` to
   * say which one moved.
   */
  gate: RiskGate;
  bg: string;
  on: string;
};

export type Market = {
  cbDecimals: number;
  /**
   * What the lent token calls itself on chain.
   *
   * Read and kept rather than assumed. It now answers `CB` ("cyka blyat"), so it
   * agrees with the `$CB` the site writes — but a deployment before this one
   * answered `WN` ("Wewen") while the screen still said $CB, and the only reason
   * that was discoverable was this field. It stays for the next time the two
   * drift apart.
   */
  cbSymbol: string;
  /**
   * What one whole $CB is worth in WETH wei — at the oracle's MAXIMUM of the
   * four windows, because $CB is what a borrower OWES.
   *
   * ⚠️ Deliberately the opposite extreme from `CollateralToken.unitWeth`, and the
   * asymmetry is the rule rather than an inconsistency: `windowMaxCB` values
   * collateral at the minimum and debt at the maximum so that every disagreement
   * between the windows resolves against the borrower. A screen that took the
   * same number for both would show a healthier ratio than the one the contract
   * enforces.
   */
  cbUnitWeth: bigint;
  available: bigint;
  /**
   * The most any ONE position may owe: `MAX_POSITION_DEBT_BPS` of `available`.
   *
   * A limit on the position's **total** debt and not on a single borrow, so the
   * room left on an open loan is this minus what it already owes. Computed here
   * once, in `bigint`, by the same rounding the contract uses — `FullMath.mulDiv`
   * truncates and so does integer division, so this lands on the contract's
   * figure rather than a rounding above it.
   *
   * It moves with the inventory in both directions: a donation raises it for
   * everybody, and every loan that opens lowers it for the next one. That is why
   * it is refreshed on the market poll rather than read once.
   */
  positionDebtCap: bigint;
  /** The limit as basis points, for saying "20%" without hardcoding 20. */
  positionDebtCapBps: number;
  /** Why $CB has no price, when it has none. See `PriceGap`. */
  cbPriceGap?: PriceGap;
  paused: boolean;

  // --- the risk surface ----------------------------------------------------

  /**
   * Whether `setRiskParams` has ever run on this deployment.
   *
   * **False blocks everything**: opening, borrowing and withdrawing all revert
   * `RiskParamsUnset` while it is. It was false on the PREVIOUS proxy for the
   * whole time this site pointed at it, which is why the screen says so in words
   * rather than presenting a form that cannot submit. It is false on this one
   * too — `riskParams()` reverts `RiskParamsUnset`, recorded at block
   * ~55,298,363. Re-read before relying on this.
   *
   * ⚠️ Derived from `riskParams()` REVERTING, not from a `riskParamsSet()` call
   * — that function was deleted. The contract now fails closed at the reader:
   * an unconfigured deployment reverts rather than handing back a struct of
   * zeros, precisely because zeros would read as "a manager turned every
   * optional check off" when the truth is "this does not work yet", and those
   * two want opposite responses.
   */
  configured: boolean;
  /** Undefined exactly when `configured` is false — there is nothing to read. */
  risk?: RiskParams;
  /** Total outstanding CB debt across every open position. A ledger, not a
      derived figure: donations raise the balance without touching debt, and a
      bad-debt close retires a loan that was never repaid. */
  totalDebt: bigint;
  /**
   * Check 2 on the CB/WETH pool, for the SENTENCE only.
   *
   * Protocol-wide — every position prices its debt against that pool — but note
   * what this is and is not: it is the deviation figure, read from the oracle so
   * the screen can say "a 14% gap, past the 10% allowed". Whether to block is
   * `RiskGate`'s answer, never this one.
   */
  cbUnstable?: Stability;

  collateral: CollateralToken[];
};

export type Position = {
  id: bigint;
  cToken: Address;
  collateralAmount: bigint;
  debtCB: bigint;
  /**
   * The position's ratio, from `ltvView(positionId)` — debt as a fraction of
   * `maxCB`, the same valuation the gate divides against.
   *
   * ⚠️ **THERE IS ONLY ONE RATIO NOW, AND THAT CLOSES A GAP THIS FILE USED TO
   * CARRY IN WRITING.** There was a second, mirrored reading — `liquidationLtv`,
   * priced in the borrower's favour — and the keeper's trigger compared against
   * THAT while this one gated borrowing. Both it and `isLiquidatable` are gone
   * from the implementation; `closeUsingCollateral` tests a liquidator with the
   * same division this reports.
   *
   * So every risk figure on the Positions screen — the colour, the risk word,
   * the "a 25% fall liquidates you" sentence and the 90 mark on every ruler —
   * is now computed from the ratio that actually decides liquidation. It was
   * computed from this one before too, which was SAFE (this is the higher of the
   * two, so the screen said liquidation was nearer than it was) but not
   * accurate. `health.ts` keeping ONE risk scale, which the handover note in
   * `public/design/` insisted on, turns out to have been the right bet: nothing
   * on the screen had to move.
   *
   * 0 reads as "unknown" to the row, which draws no bar rather than a green one.
   */
  ltvBps: bigint;
};


const lending = { address: DEPLOYMENT.lending, abi: lendingAbi } as const;
const oracle = { address: DEPLOYMENT.oracle, abi: oracleAbi } as const;

/** One whole token, as an integer. */
const unit = (decimals: number) => 10n ** BigInt(decimals);

/** The four trailing prices, as the oracle hands them back. */
type TrailingSet = { spot: bigint; twap5m: bigint; twap30m: bigint; twap2h: bigint };

const trailingExtremes = (set: TrailingSet) => {
  const all = [set.spot, set.twap5m, set.twap30m, set.twap2h];
  return {
    lowest: all.reduce((a, b) => (b < a ? b : a)),
    highest: all.reduce((a, b) => (b > a ? b : a)),
  };
};

/**
 * `|value - baseline|` as basis points OF THE BASELINE, which is always the
 * LONGER window of the pair — the same denominator `RiskChecks._deviationBps`
 * uses, and the meaningful reading: how far has the fast number run from the
 * slow one.
 *
 * A zero baseline cannot be divided by; a non-zero value against it is an
 * infinite deviation, which is the fail-closed answer the contract gives too.
 */
const deviationBps = (value: bigint, baseline: bigint): number => {
  if (baseline === 0n) return value === 0n ? 0 : Number.POSITIVE_INFINITY;
  const diff = value > baseline ? value - baseline : baseline - value;
  return Number((diff * 10_000n) / baseline);
};

/**
 * The largest of the three adjacent gaps — `spot ↔ 5m`, `5m ↔ 30m`,
 * `30m ↔ 2h` — which is the one that decides whether check 2 refuses.
 *
 * Adjacent rather than all-pairs, matching the contract: the windows are nested,
 * so `spot ↔ 2h` is implied by the chain and adding it would double-count the
 * same divergence.
 */
const worstDeviationBps = (set: TrailingSet) =>
  Math.max(
    deviationBps(set.spot, set.twap5m),
    deviationBps(set.twap5m, set.twap30m),
    deviationBps(set.twap30m, set.twap2h)
  );

/**
 * Why a `quoteTrailing` failed, in the three terms `PriceGap` names.
 *
 * ⚠️ **THE SAME CONDITION ARRIVES TWO COMPLETELY DIFFERENT WAYS DEPENDING ON THE
 * AMM, and testing one proves nothing about the other.** "This pool has less
 * history than the two-hour window needs" is a bare `Error(string)` reading
 * `OLD` from Uniswap's own `observe` on V3 — no ABI entry can decode it, so it
 * is matched on the reason text — and a typed `TargetPredatesPool` from the
 * CBLaunch hook on V4. Both are `history`; both are the common case; both have
 * the same remedy, which is waiting.
 *
 * ⚠️ `TargetPredatesPool` is what this deployment's CB pool answers TODAY, so
 * the V4 half of this is the half currently doing the work.
 */
function priceGapOf(e: unknown): PriceGap {
  if (e instanceof BaseError) {
    const revert = e.walk((err) => err instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      if (revert.reason === "OLD") return "history";
      switch (revert.data?.errorName) {
        /* The pool cannot reach back far enough — the one a wait fixes. */
        case "TargetPredatesPool":
        case "ObservationsUnavailable":
        case "HistoryUnreliable":
          return "history";
        /* The pool is not one this oracle can read at all: never initialised
           (V3), or not a native-paired CBLaunch pool with observations on (V4).
           An operator problem in every case, and not one that clears. */
        case "UninitializedPool":
        case "NotWethPair":
        case "NotNativePair":
        case "NotLaunchPool":
        case "ObservationsDisabled":
          return "uninitialised";
      }
    }
  }
  return "unavailable";
}

async function readMetadata(address: Address) {
  // Settled, not `all`: one token with a bytes32 symbol must not blank the list.
  const [symbol, name, decimals] = await Promise.allSettled([
    publicClient.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
    publicClient.readContract({ address, abi: erc20Abi, functionName: "name" }),
    publicClient.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
  ]);
  return {
    symbol: symbol.status === "fulfilled" ? symbol.value : "???",
    name: name.status === "fulfilled" ? name.value : "Unknown token",
    // 18 is the safe guess only for display; every amount below is computed from
    // whatever this returns, so a token that fails this read is one we cannot
    // size a loan for. It stays in the list, disabled by the contract or not.
    decimals: decimals.status === "fulfilled" ? Number(decimals.value) : 18,
  };
}

/**
 * Decode a `checkRisksView` failure into the reason it actually gave.
 *
 * The revert IS the answer — see `RiskGate`. Four situations that a boolean
 * would flatten into one `false`, each wanting a different sentence and a
 * different remedy.
 */
function gateOf(e: unknown): RiskGate {
  if (e instanceof BaseError) {
    const revert = e.walk((err) => err instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      /* `OLD` is a bare string revert from Uniswap's own `observe`, not a custom
         error — there is no ABI entry that could decode it, so it is matched on
         the reason string. It is the common one and the only one with a remedy. */
      if (revert.reason === "OLD") return { kind: "history" };
      switch (revert.data?.errorName) {
        case "MarketUnstable":
          return { kind: "marketUnstable" };
        case "LiquidityUnstable":
          return { kind: "liquidityUnstable" };
        /* ⚠️ V4's spellings of "this pool cannot serve the two-hour read",
           alongside the V3 `OLD` string above. `LiquidityHistoryUnavailable`
           comes from the DEPTH check rather than a price read and gets its own
           kind — see `RiskGate`, where the reasoning is that the `history`
           sentence would be confidently wrong about both the cause and the
           remedy. */
        case "TargetPredatesPool":
        case "ObservationsUnavailable":
        case "HistoryUnreliable":
          return { kind: "history" };
        case "LiquidityHistoryUnavailable":
          return { kind: "depthUnreadable" };
        case "UninitializedPool":
        case "NotWethPair":
        case "NotNativePair":
        case "NotLaunchPool":
        case "ObservationsDisabled":
          return { kind: "uninitialised" };
        case "RiskParamsUnset":
          return { kind: "unconfigured" };
      }
    }
  }
  return { kind: "unavailable" };
}

export async function loadMarket(): Promise<Market> {
  const [tokens, available, paused, rawCbDecimals, cbSymbol, rawCapBps, rawRisk, totalDebt, cbPool] =
    await Promise.all([
      publicClient.readContract({ ...lending, functionName: "collateralTokens" }),
      publicClient.readContract({ ...lending, functionName: "availableCB" }),
      publicClient.readContract({ ...lending, functionName: "paused" }),
      publicClient.readContract({ address: DEPLOYMENT.cb, abi: erc20Abi, functionName: "decimals" }),
      publicClient
        .readContract({ address: DEPLOYMENT.cb, abi: erc20Abi, functionName: "symbol" })
        .catch(() => "???"),
      /* An implementation without this constant is one without the cap, so the
         fallback is "no limit" rather than a guess at one — 10_000 bps of the
         inventory is exactly the liquidity check that was already there. */
      publicClient
        .readContract({ ...lending, functionName: "MAX_POSITION_DEBT_BPS" })
        .catch(() => 10_000n),
      /* ⚠️ ALLOWED TO FAIL, AND THE FAILURE IS THE ANSWER. `riskParamsSet()` is
         gone; `riskParams()` reverts `RiskParamsUnset` on a deployment nobody
         has configured rather than returning a struct of zeros. So `undefined`
         here means "not configured yet", which is a different thing from "every
         optional check is switched off" — and the zero struct the old function
         would have handed back is indistinguishable from the second. Failing
         closed at the reader is the same choice the gate makes. */
      publicClient.readContract({ ...lending, functionName: "riskParams" }).catch(() => undefined),
      publicClient.readContract({ ...lending, functionName: "totalDebtCB" }),
      /* The CB pool read off the lending contract rather than off the manifest.
         ⚠️ A `PoolRef` STRUCT now, not an address — on this deployment it is a
         V4 CBLaunch pool, which has no address to write down at all. It is
         handed to the oracle whole. */
      publicClient.readContract({ ...lending, functionName: "cbPool" }),
    ]);

  const cbDecimals = Number(rawCbDecimals);
  const positionDebtCapBps = Number(rawCapBps);
  // Truncating division, matching the contract's `FullMath.mulDiv` — the
  // stricter side, so a Max computed from it is one the contract accepts.
  const positionDebtCap = (available * rawCapBps) / 10_000n;

  const risk: RiskParams | undefined = rawRisk ? { ...rawRisk } : undefined;
  const configured = !!risk?.isConfigured;

  /**
   * The $CB price, and check 2's deviation figure for the CB pool, out of one
   * read.
   *
   * Zero rather than an exception that takes the screen with it: a pool that
   * cannot be priced makes borrowing impossible and leaves every other fact on
   * this page true and worth showing — the coin roster, which of them are
   * enabled, the inventory, the minimums. Zero is already the codebase's answer
   * to "no price": `valueInWeth` and `borrowForLtv` both return 0 for it, so
   * amounts read as unknown instead of as wrong.
   *
   * The MAXIMUM of the four windows, because $CB is the debt. See `cbUnitWeth`.
   */
  let cbPriceGap: PriceGap | undefined;
  let cbUnstable: Stability | undefined;
  const cbUnitWeth = await publicClient
    .readContract({
      ...oracle,
      /* ⚠️ TWO ARGUMENTS NOW. The pair is implied by the pool — every reading is
         the pool's own token priced in ETH — so the `baseToken`/`quoteToken`
         pair that used to say which way round this went is gone, and with it the
         one genuine hazard of the old signature. */
      functionName: "quoteTrailing",
      args: [cbPool, unit(cbDecimals)],
    })
    .then((set) => {
      if (risk?.marketStabilityEnabled) {
        const worstBps = worstDeviationBps(set);
        if (worstBps > risk.maxDeviationBps)
          cbUnstable = { worstBps, maxBps: risk.maxDeviationBps };
      }
      return trailingExtremes(set).highest;
    })
    .catch((e) => {
      cbPriceGap = priceGapOf(e);
      return 0n;
    });

  /* ⚠️ THE CB POOL'S DEPTH IS NO LONGER MEASURED HERE, and the read that used to
     do it was deleted rather than rescaled. It compared `minTrailingLiquidity`
     against `minHistoricalLiquidity`, a FLOOR — and the contract's depth check
     is a STABILITY test now, comparing live↔5m↔30m↔2h against a tolerance. The
     two ask different questions and a floor could never see the thing this is
     aimed at: the harmonic mean the accumulator produces moves 0.3% for a
     one-second spike UP and by a factor of thirty million for a one-second dip,
     so a floor only ever stopped just-in-time liquidity indirectly. Keeping the
     old comparison against the new parameter would have been a blocker
     confidently answering a question nobody asks. `checkRisksView` below is the
     replacement, and it is the gate rather than a mirror of it. */

  const collateral = (
    await Promise.all(
      tokens.map(async (address): Promise<CollateralToken> => {
        const [meta, cfg, gate] = await Promise.all([
          readMetadata(address),
          publicClient.readContract({ ...lending, functionName: "collateralConfigs", args: [address] }),
          /* The two market-wide checks, run by the contract, for this coin's
             pool and the CB pool together. One `eth_call` — it quotes nothing,
             so viem folds it into the multicall batch with everything else on
             this refresh.

             ⚠️ ON THE ORACLE, AND IT TAKES THE LENDING ADDRESS. The
             one-argument version on the lending contract is ABSENT from this
             implementation — calling it would revert with empty data, so every
             coin would show `unavailable` and the screen would say nothing was
             wrong in particular. */
          publicClient
            .readContract({ ...oracle, functionName: "checkRisksView", args: [DEPLOYMENT.lending, address] })
            .then((): RiskGate => ({ kind: "ok" }))
            .catch(gateOf),
        ]);
        /* ⚠️ ONE STRUCT, NOT FOUR VALUES. `collateralConfigs` returns a struct
           whose first field is itself a `PoolRef`, so the old positional
           destructuring does not merely rename fields — the bytes do not decode
           into it at all. */
        const { pool, enabled, minCollateralAmount } = cfg;

        /* Priced here, once per refresh, rather than on demand per keystroke.
           `quoteAtTick` is a mulDiv and so linear in the amount, which is what
           makes a unit price scalable to any amount locally — the alternative
           was an RPC round trip for every pixel of the ruler.

           The MINIMUM of the four windows, because this is collateral. */
        let priceGap: PriceGap | undefined;
        let unstable: Stability | undefined;
        const unitWeth = await publicClient
          .readContract({
            ...oracle,
            functionName: "quoteTrailing",
            args: [pool, unit(meta.decimals)],
          })
          .then((set) => {
            if (risk?.marketStabilityEnabled) {
              const worstBps = worstDeviationBps(set);
              if (worstBps > risk.maxDeviationBps)
                unstable = { worstBps, maxBps: risk.maxDeviationBps };
            }
            return trailingExtremes(set).lowest;
          })
          // A token the oracle will not price is still listed, still repayable,
          // and simply has no value to show. Zero is the "unknown" here and
          // every caller treats it as such rather than as "worthless".
          .catch((e) => {
            priceGap = priceGapOf(e);
            return 0n;
          });

        const listed = rosterEntry(meta.symbol);
        return {
          address,
          ...meta,
          /* The roster wins over the token where the design has an opinion, for
             the ticker as well as the name. The address is the identity — the
             ticker is copy, and the chain is not where copy is decided. */
          symbol: listed?.sym ?? meta.symbol,
          name: listed?.name ?? meta.name,
          /** What the token itself answers, kept for the record. */
          onChainSymbol: meta.symbol,
          enabled,
          minCollateral: minCollateralAmount,
          pool,
          /* The tier that applies, not the router argument — see `poolFeeOf`.
             `cfg.poolFee` is 0 on a V4 pool and using it directly would report
             a fee-free swap. */
          poolFee: poolFeeOf(pool, Number(cfg.poolFee)),
          unitWeth,
          priceGap,
          unstable,
          gate,
          ...coinColour(meta.symbol),
        };
      })
    )
  ).sort((a, b) => rosterIndex(a.symbol) - rosterIndex(b.symbol));

  return {
    cbDecimals,
    cbSymbol,
    cbUnitWeth,
    available,
    positionDebtCap,
    positionDebtCapBps,
    cbPriceGap,
    paused,
    configured,
    risk,
    totalDebt,
    cbUnstable,
    collateral,
  };
}

/**
 * What an amount of a token is worth, in WETH wei.
 *
 * WETH and not dollars. The contract prices everything through Uniswap pools
 * against WETH and there is no USD feed anywhere in it, so the sub-values under
 * each field are denominated in the unit the protocol actually thinks in. The
 * design prototype shows "$ 15,398" there; a dollar figure on this page would be
 * a number nothing on chain could be held to.
 */
export const valueInWeth = (amount: bigint, decimals: number, unitWeth: bigint) =>
  unitWeth <= 0n ? 0n : (amount * unitWeth) / unit(decimals);

/**
 * The ratio the contract would compute for a hypothetical position, as a
 * percentage — check 1, mirrored.
 *
 * Scaled from unit prices rather than quoting each amount: `quoteAtTick` is a
 * `mulDiv` and so linear in the amount, which is the difference between a ruler
 * that moves and one that fires an RPC call per pixel. Returns 0 with no debt
 * and 0 with no collateral value — the caller has nothing to draw either way.
 *
 * It lands on `windowMaxCB` to within a wei of rounding, and that is true by
 * construction rather than by luck: the two unit prices it multiplies are the
 * same extremes the contract takes — collateral at the MINIMUM of the four
 * trailing windows, $CB at the MAXIMUM — read from the same library through
 * `CBOracle`. Feed it a `unitWeth` taken from the wrong end and it will report a
 * number the gate does not agree with, which is the only way this can go wrong.
 *
 * ⚠️ **IT MIRRORS ONE LEG OF TWO.** `maxCB` is the minimum of the window leg this
 * scales and an executable quote that pays both pool fees and the price impact of
 * the size — so `windowMaxCB >= maxCB` always, and this ratio can read UNDER what
 * the gate computes whenever the pool is too thin to sell the position through.
 * The two agree on today's collateral at small sizes and diverge as the amount
 * grows, which is exactly the case a ruler cannot draw. Use it to DRAW, and
 * `useBorrowLimit` to size.
 */
export function ltvPercentFor(
  collateralWei: bigint,
  borrowWei: bigint,
  token: Pick<CollateralToken, "decimals" | "unitWeth">,
  cbDecimals: number,
  cbUnitWeth: bigint
): number {
  const coll = valueInWeth(collateralWei, token.decimals, token.unitWeth);
  const debt = valueInWeth(borrowWei, cbDecimals, cbUnitWeth);
  if (coll <= 0n || debt <= 0n) return 0;
  // Through Number only at the end, on a ratio that is at most a few hundred.
  return Number((debt * 1_000_000n) / coll) / 10_000;
}

/**
 * The two directions the ruler can push, given which field the visitor pinned.
 *
 * Whichever amount was typed last is held and the other one moves — because LTV
 * is a ratio, so dragging it can only change one side, and which side depends on
 * whether you arrived saying "I am locking this much" or "I want this much $CB".
 *
 * Both legs are quoted at the extreme the contract itself uses — collateral at
 * the oracle's minimum, $CB at its maximum — so a borrow sized here lands on
 * what the contract computes rather than under it, and the wei of rounding
 * between them can fall either way. `UI_MAX_LTV` is what leaves the headroom for
 * that, and the simulate before the write is what actually proves it.
 *
 * ⚠️ SIZING A MAX FROM THIS IS NOT ENOUGH. It inverts the WINDOW leg of the
 * valuation and that leg only; `maxCB` is the minimum of it and an executable
 * quote, which is non-linear in the amount and can bind under it. A "Max" from
 * here alone is a number the simulate can refuse, which is the one thing a Max
 * button must never be. See `useBorrowLimit`.
 */
export function borrowForLtv(
  collateralWei: bigint,
  ltv: number,
  token: Pick<CollateralToken, "decimals" | "unitWeth">,
  cbDecimals: number,
  cbUnitWeth: bigint
): bigint {
  if (collateralWei <= 0n || cbUnitWeth <= 0n) return 0n;
  const coll = valueInWeth(collateralWei, token.decimals, token.unitWeth);
  const targetDebtWeth = (coll * BigInt(Math.round(ltv * 100))) / 10_000n;
  return (targetDebtWeth * unit(cbDecimals)) / cbUnitWeth;
}

export function collateralForLtv(
  borrowWei: bigint,
  ltv: number,
  token: Pick<CollateralToken, "decimals" | "unitWeth">,
  cbDecimals: number,
  cbUnitWeth: bigint
): bigint {
  if (borrowWei <= 0n || ltv <= 0 || token.unitWeth <= 0n) return 0n;
  const debt = valueInWeth(borrowWei, cbDecimals, cbUnitWeth);
  const neededCollWeth = (debt * 10_000n) / BigInt(Math.round(ltv * 100));
  return (neededCollWeth * unit(token.decimals)) / token.unitWeth;
}

/** The inverse, for reading a position back: what its debt is worth as a ratio. */
export function ltvPercent(ltvBps: bigint) {
  return Number(ltvBps) / 100;
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

type Loaded<T> = { data?: T; error?: string; loading: boolean; refresh: () => void };

/**
 * One result, stamped with the key it was fetched for.
 *
 * Every hook below stores this shape rather than a bare value, and reads it back
 * only when the stamp still matches what is being asked for now. That is what
 * makes a stale answer unreachable instead of merely unlikely: switch coin and
 * the previous coin's prices are not "about to be replaced", they are already
 * not being returned — so a borrow amount can never be computed from the price
 * of a coin the visitor is no longer locking.
 *
 * It also keeps `loading` derived. A separate loading flag set at the top of an
 * effect is a synchronous state write during render's commit, which React 19
 * flags for good reason; `!current` says the same thing and cannot fall out of
 * step with the data it describes.
 */
type Stamped<T> = { key: string; data?: T; error?: string };

const settled = <T,>(entry: Stamped<T> | undefined, key: string | undefined) =>
  entry && key && entry.key === key ? entry : undefined;

/**
 * The market, refreshed on a timer.
 *
 * 30 seconds, well inside the deployment's TWAP window (3600s as configured
 * today): fast enough that a price cannot move a whole window without the screen
 * noticing, slow enough not to hammer a public endpoint from a page people leave
 * open.
 */
export function useMarket(): Loaded<Market> {
  const [entry, setEntry] = useState<Stamped<Market>>();
  const [tick, setTick] = useState(0);
  const key = `market:${tick}`;

  useEffect(() => {
    let live = true;
    loadMarket()
      .then((data) => live && setEntry({ key, data }))
      .catch(() => live && setEntry({ key, error: "Could not reach Robinhood Chain." }));
    return () => {
      live = false;
    };
  }, [key]);

  useEffect(() => {
    // A hidden tab has nobody watching the figures, so it does not poll — that is
    // just heat on a public RPC. Returning to the tab refreshes once, because the
    // numbers it is showing went stale while it was away.
    const id = window.setInterval(() => {
      if (!document.hidden) setTick((t) => t + 1);
    }, 30_000);
    const onVisible = () => {
      if (!document.hidden) setTick((t) => t + 1);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  /* Held across a refresh on purpose: the 30-second poll must not blank the
     figures every half minute. Only the very first load shows nothing. */
  const current = settled(entry, key) ?? entry;
  return {
    data: current?.data,
    error: current?.error,
    loading: !current,
    refresh: useCallback(() => setTick((t) => t + 1), []),
  };
}

/* usePrices is gone. Unit prices now ride on the market refresh — see
   loadMarket — because the redesigned screen prices four things at once (both
   fields, every position row and the Max) and a per-selection hook could only
   ever answer for the coin currently picked. One poll, one set of prices. */

export function usePositions(account?: Address): Loaded<Position[]> {
  const [entry, setEntry] = useState<Stamped<Position[]>>();
  const [tick, setTick] = useState(0);
  const key = account ? `${account}:${tick}` : undefined;

  useEffect(() => {
    if (!key || !account) return;
    let live = true;
    (async () => {
      const ids = await publicClient.readContract({
        ...lending,
        functionName: "positionsOf",
        args: [account],
      });
      return Promise.all(
        ids.map(async (id): Promise<Position> => {
          /* ⚠️ ONE RATIO, NOT TWO. `liquidationLtv` and `isLiquidatable` are
             gone from the implementation — the mirrored reading that used to
             gate a keeper was deleted and `closeUsingCollateral` now tests a
             liquidator with the same division `ltv` reports. Calling either
             here would be the silent failure this repo keeps meeting: a proxy
             accepts a call to a selector its implementation lacks and reverts
             with nothing to read.

             `ltvView` rather than `ltv`: same number, but `view`, so viem folds
             every position's ratio into the multicall batch instead of one
             simulate each. It is allowed to fail — it reads pools, and a pool
             that cannot serve two hours reverts `OLD`, which must not blank a
             position: the exits that need no price at all (`repay`,
             `addCollateral`, `closeUsingCollateral`) are exactly the ones a
             borrower needs reachable in that state. 0 reads as "unknown" to the
             row, which draws no bar rather than a green one. */
          const [[, cToken, collateralAmount, debtCB], ltv] = await Promise.all([
            publicClient.readContract({ ...lending, functionName: "positions", args: [id] }),
            publicClient
              .readContract({ ...lending, functionName: "ltvView", args: [id] })
              .catch(() => 0n),
          ]);
          return { id, cToken, collateralAmount, debtCB, ltvBps: ltv };
        })
      );
    })()
      .then((data) => live && setEntry({ key, data }))
      .catch(() => live && setEntry({ key, error: "Could not load your positions." }));
    return () => {
      live = false;
    };
  }, [key, account]);

  /* Positions are never shown across a change of account — that would be showing
     one person somebody else's money — so this matches on the address, and the
     tick is allowed to differ so a refresh does not blank the list. */
  const sameAccount = entry && account && entry.key.startsWith(`${account}:`) ? entry : undefined;

  return {
    data: sameAccount?.data,
    error: sameAccount?.error,
    loading: !!key && !sameAccount,
    refresh: useCallback(() => setTick((t) => t + 1), []),
  };
}

// ---------------------------------------------------------------------------
// Sizing a borrow: arithmetic on the contract's own valuation
// ---------------------------------------------------------------------------

/**
 * The largest ADDITIONAL borrow this collateral supports, and which limit says
 * so.
 *
 * ⚠️ **THIS USED TO BE `CBLendingLens.maxBorrow` AND IT IS ARITHMETIC AGAIN.**
 * That is not a simplification for its own sake — the shape of the rule changed
 * underneath it. There used to be five checks, and executable liquidation
 * coverage was a SEPARATE gate that quoted the real sale route through QuoterV2:
 * non-linear in the amount, able to bind far below 80%, and invisible to
 * anything on this side. Inverting five checks needed a contract, so there was
 * one.
 *
 * There are three checks now and only one of them is about an amount. The
 * coverage quote did not go away — it became a LEG of `maxCB`, which is the
 * single valuation the gate divides against. So the entire entry rule is
 * `debtCB <= maxCB(cToken, collateral) * MAX_LTV_BPS / BPS`, and asking `maxCB`
 * for its number and multiplying is not an approximation of the gate: it is the
 * gate's own two operands. **No lens can beat that, and one compiled from a
 * different commit is strictly worse** — the old one still answers in terms of
 * `byCoverage` and `byGlobalDebt`, two limits this contract does not have.
 *
 * The other two checks are all-or-nothing and are not in here at all; they
 * refuse one wei as readily as a million, so there is no quantity to solve for.
 * `RiskGate` reports them separately and the screen blocks on them in their own
 * right. A figure from here means "the most that would be allowed, ONCE the
 * market lets you borrow at all".
 */
export type BorrowLimit = {
  /** The answer: the smallest of the three below. */
  maxBorrowCB: bigint;
  /** `maxCB * MAX_LTV_BPS / BPS`, less what is already owed. Both legs of the
      valuation are in here, the executable one included. */
  byLtv: bigint;
  /** What the desk actually holds. */
  byInventory: bigint;
  /** `MAX_POSITION_DEBT_BPS` of the inventory, less what is already owed. */
  byPositionCap: bigint;
};

/** Which of the three is binding — for saying WHY a Max is what it is. */
export type BorrowLimitReason = "ltv" | "inventory" | "positionCap";

/**
 * Which limit produced `maxBorrowCB`.
 *
 * `maxBorrowCB` IS the minimum of the three, so equality is the test — there is
 * no arithmetic here, only a choice of which to name when more than one is tied.
 * Most-surprising first: the two inventory limits are facts about the desk that
 * nothing else on the page hints at, while `ltv` is the limit the ruler is
 * already drawing and naming it adds nothing the visitor cannot see.
 */
export function bindingLimit(limit: BorrowLimit): BorrowLimitReason {
  const m = limit.maxBorrowCB;
  if (limit.byPositionCap === m) return "positionCap";
  if (limit.byInventory === m) return "inventory";
  return "ltv";
}

/**
 * A boundary figure, shaded by `SAFETY_BPS` so it is a number that actually goes
 * through.
 *
 * ⚠️ **THE CONTRACT ANSWERS ON THE BOUNDARY, DELIBERATELY.** `maxCB * 80%` is
 * the largest debt `_requireRiskChecksPass` accepts and one wei past it reverts.
 * That is the right behaviour for the contract and the wrong number for a
 * button, because the two calls are not in the same block: between the
 * `eth_call` that sizes a Max and the `openPosition` that spends it, any trade
 * on either pool moves the answer — and half of those moves are the wrong way.
 * The executable leg makes that sharper than it used to be, since it reads live
 * pool state rather than a trailing average.
 *
 * So the same shading the ratio already gets (`UI_MAX_LTV` is `MAX_LTV` less
 * this) is applied here, for the same reason and by the same constant. A quarter
 * of one percent is far more than the drift over a few blocks and invisible on a
 * figure nobody reads to four decimals.
 *
 * ⚠️ SHADE THE OFFER, NOT THE RULE. This belongs on what a Max button FILLS IN.
 * It must not be used to decide whether a typed amount is refused — that check
 * is against the contract's real limit, or the screen blocks borrows the
 * contract would have taken.
 */
export const shadeForSafety = (amount: bigint) =>
  (amount * BigInt(10_000 - SAFETY_BPS)) / 10_000n;

const sub = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
const min3 = (a: bigint, b: bigint, c: bigint) => (a < b ? (a < c ? a : c) : b < c ? b : c);

/**
 * The three limits, given the contract's valuation and the desk's figures.
 *
 * Kept apart from the reads so it is testable and so both hooks below share one
 * copy of the arithmetic — the opening form and a position's Borrow tab must
 * not disagree about what the cap is.
 *
 * ⚠️ `MAX_LTV_BPS` and `MAX_POSITION_DEBT_BPS` are the contract's own constants,
 * read on the market poll rather than written down, and the divisions truncate
 * exactly as `FullMath.mulDiv` does — so these land ON the contract's figure
 * rather than a rounding above it.
 */
function borrowLimitFrom({
  maxCB,
  existingDebtCB,
  available,
  positionDebtCap,
}: {
  maxCB: bigint;
  existingDebtCB: bigint;
  available: bigint;
  positionDebtCap: bigint;
}): BorrowLimit {
  // The ceiling is on the position's TOTAL debt, so what is borrowable now is
  // that ceiling less what is already owed. Same for the concentration cap.
  const byLtv = sub((maxCB * BigInt(MAX_LTV * 100)) / 10_000n, existingDebtCB);
  const byPositionCap = sub(positionDebtCap, existingDebtCB);
  const byInventory = available;
  return {
    maxBorrowCB: min3(byLtv, byInventory, byPositionCap),
    byLtv,
    byInventory,
    byPositionCap,
  };
}

/**
 * The most $CB this collateral could borrow right now, valued by the contract.
 *
 * ⚠️ **`maxCB` IS AN `eth_call`, NOT A WRITE**, even though the function is
 * `nonpayable`. Its executable leg goes through QuoterV2, which quotes by
 * executing the swap and reverting with the result, so nothing that routes
 * through it can be `view` and every caller inherits that. `simulateContract`
 * runs it against real state and throws the state away. Nothing here may ever
 * reach `writeContract`.
 *
 * ⚠️ **THE NON-`view` ONE ON PURPOSE, THOUGH `maxCBView` EXISTS AND BATCHES.**
 * This is the number behind a Max button, so it is read through the same quoter
 * the gate itself calls rather than through `viewQuoter` — which is optional,
 * validated nowhere, and a different contract. The two agreed to the wei when
 * checked, and if they ever stop, the one that must be right is the gate's.
 *
 * Debounced, because the collateral amount changes per keystroke and each call
 * walks real ticks in two pools. 400ms is long enough that typing an amount
 * costs one call rather than eight, and short enough that the Max is right by
 * the time a hand reaches it.
 *
 * It fails for ordinary reasons that are not faults: `InvalidPool` before an
 * admin whitelists the coin, `RiskParamsUnset` before one configures the checks,
 * and `OLD` from a pool without two hours of history. All of those are
 * conditions the market poll already knows about and says better, so this
 * reports `undefined` and lets the screen's own blockers do the talking rather
 * than putting a second, worse sentence next to them.
 */
export function useBorrowLimit(
  cToken?: Address,
  collateralAmount?: bigint,
  existingDebtCB = 0n,
  market?: Pick<Market, "available" | "positionDebtCap">
): { limit?: BorrowLimit; loading: boolean } {
  const [entry, setEntry] = useState<Stamped<BorrowLimit>>();
  const key =
    cToken && collateralAmount !== undefined && collateralAmount > 0n && market
      ? `${cToken}:${collateralAmount}:${existingDebtCB}:${market.available}:${market.positionDebtCap}`
      : undefined;

  useEffect(() => {
    if (!key || !cToken || collateralAmount === undefined || !market) return;
    let live = true;
    const timer = window.setTimeout(() => {
      publicClient
        /* ⚠️ ON THE ORACLE, WITH THE LENDING ADDRESS IN FRONT.
           `maxCB(address,uint256)` is ABSENT from this implementation — the
           whole valuation family moved — and a call to a selector a proxy's
           implementation lacks reverts with EMPTY data, which this `catch`
           would swallow silently. The Max button would simply never appear and
           nothing on screen would say why. */
        .simulateContract({
          ...oracle,
          functionName: "maxCB",
          args: [DEPLOYMENT.lending, cToken, collateralAmount],
        })
        .then(({ result }) => {
          if (!live) return;
          setEntry({
            key,
            data: borrowLimitFrom({
              maxCB: result,
              existingDebtCB,
              available: market.available,
              positionDebtCap: market.positionDebtCap,
            }),
          });
        })
        /* Deliberately silent — see the note above. The reasons this fails are
           conditions the market poll reports in full sentences. */
        .catch(() => live && setEntry({ key }));
    }, 400);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [key, cToken, collateralAmount, existingDebtCB, market]);

  /* Stamped on every input with no tick to relax: a borrow limit for a different
     amount is not stale, it is wrong, and it is the number behind a Max button.
     Better to show none for 400ms than the previous coin's. */
  const current = settled(entry, key);
  return { limit: current?.data, loading: !!key && !current };
}

/**
 * The same question for an OPEN position — the Max on a position's Borrow tab.
 *
 * Reads the position's collateral and debt ON CHAIN at the block it runs in
 * rather than taking this page's copy, which is up to thirty seconds old. That
 * matters most here, where the concentration cap is measured against an
 * inventory every other loan is also drawing down.
 */
export function usePositionBorrowLimit(
  positionId?: bigint,
  market?: Pick<Market, "available" | "positionDebtCap">
): { limit?: BorrowLimit; loading: boolean } {
  const [entry, setEntry] = useState<Stamped<BorrowLimit>>();
  const key =
    positionId !== undefined && market
      ? `${positionId}:${market.available}:${market.positionDebtCap}`
      : undefined;

  useEffect(() => {
    if (!key || positionId === undefined || !market) return;
    let live = true;
    (async () => {
      const [, cToken, collateralAmount, debtCB] = await publicClient.readContract({
        ...lending,
        functionName: "positions",
        args: [positionId],
      });
      const { result } = await publicClient.simulateContract({
        ...oracle,
        functionName: "maxCB",
        args: [DEPLOYMENT.lending, cToken, collateralAmount],
      });
      return borrowLimitFrom({
        maxCB: result,
        existingDebtCB: debtCB,
        available: market.available,
        positionDebtCap: market.positionDebtCap,
      });
    })()
      .then((data) => live && setEntry({ key, data }))
      .catch(() => live && setEntry({ key }));
    return () => {
      live = false;
    };
  }, [key, positionId, market]);

  const current = settled(entry, key);
  return { limit: current?.data, loading: !!key && !current };
}

/**
 * The most collateral a position could withdraw and still clear the LTV rule.
 *
 * ⚠️ **THIS CANNOT BE DIVISION, AND THE CONTRACT SUPPLIES THE INVERSE FOR
 * EXACTLY THAT REASON.** `maxCB` is the minimum of two legs and they invert
 * differently. The window leg is `mulDiv` and so linear — halve the collateral
 * and you halve the value, so the collateral needed for a given debt is one
 * division. The executable leg walks real ticks and is concave in the amount:
 * there is no arithmetic inverse of it at all, and dividing anyway understates
 * what the position must keep, which is the direction that hands somebody a
 * withdrawal the simulate then refuses.
 *
 * `maxCollateralForExactOutput` asks the quoter the question backwards instead —
 * "what must be SOLD to raise exactly this much $CB" — and the contract's own
 * note pins it as the exact inverse of `maxCBForExactInput`, the same curve in
 * the same direction. So the collateral this position must keep is the LARGER of
 * the two inversions, and what is left over is withdrawable.
 *
 * The target is `debt / MAX_LTV`, rounded UP: that is the value the remaining
 * collateral has to carry, and rounding it down would leave the position one wei
 * over the line.
 *
 * A full withdrawal can never pass — zero collateral prices to an infinite ratio
 * — so this is always short of the whole balance. Reclaiming everything goes
 * through Repay or Close.
 */
export function useWithdrawLimit(positionId?: bigint): { max?: bigint; loading: boolean } {
  const [entry, setEntry] = useState<Stamped<bigint>>();
  const key = positionId?.toString();

  useEffect(() => {
    if (!key || positionId === undefined) return;
    let live = true;
    (async () => {
      const [, cToken, collateralAmount, debtCB] = await publicClient.readContract({
        ...lending,
        functionName: "positions",
        args: [positionId],
      });
      if (debtCB === 0n) return collateralAmount;

      // The value the remaining collateral must still carry. Rounds up.
      const needed = (debtCB * 10_000n + BigInt(MAX_LTV * 100) - 1n) / BigInt(MAX_LTV * 100);

      const [windowValue, coverageOn] = await Promise.all([
        // Linear, so one reading inverts by proportion: the fraction of today's
        // collateral whose window value is `needed`. On the oracle now, like
        // every other reading that takes a cToken and an amount.
        publicClient.readContract({
          ...oracle,
          functionName: "windowMaxCB",
          args: [DEPLOYMENT.lending, cToken, collateralAmount],
        }),
        /* ⚠️ ASKED, NOT ASSUMED. `maxCollateralForExactOutput` quotes whatever it
           is given regardless of `liquidationCoverageEnabled` — that switch
           governs whether the VALUATION consults the executable leg, not whether
           the quote can be asked for. So on a deployment with the leg switched
           off, inverting it anyway would make every withdrawal smaller than the
           contract allows, for a rule that is not running. */
        publicClient
          .readContract({ ...lending, functionName: "riskParams" })
          .then((p) => p.liquidationCoverageEnabled)
          .catch(() => false),
      ]);

      const byExecutable = coverageOn
        ? await publicClient
            .simulateContract({
              ...oracle,
              functionName: "maxCollateralForExactOutput",
              args: [DEPLOYMENT.lending, cToken, needed],
            })
            .then(({ result }) => result)
            .catch(() => 0n)
        : 0n;

      const byWindow =
        windowValue > 0n
          ? (collateralAmount * needed + windowValue - 1n) / windowValue
          : collateralAmount;

      const keep = byWindow > byExecutable ? byWindow : byExecutable;
      return keep >= collateralAmount ? 0n : collateralAmount - keep;
    })()
      .then((data) => live && setEntry({ key, data }))
      .catch(() => live && setEntry({ key }));
    return () => {
      live = false;
    };
  }, [key, positionId]);

  const current = settled(entry, key);
  return { max: current?.data, loading: !!key && !current };
}

// ---------------------------------------------------------------------------
// Closing with the position's own collateral
// ---------------------------------------------------------------------------

/**
 * What `closeUsingCollateral` would do right now, in one of three answers.
 *
 * `ok` carries the collateral the owner keeps. `short` carries the $CB the sale
 * falls short by — enough to act on, since topping up by exactly that much makes
 * a plain `repay` close the loan. `error` is anything else, already in words.
 */
export type CloseQuote =
  | { kind: "ok"; returned: bigint }
  | { kind: "short"; shortfall: bigint }
  | { kind: "error"; message: string };

/**
 * Price the close by simulating the close.
 *
 * No TWAP and no reserve arithmetic. `eth_call` runs the real exact-output swap
 * against real pool state and returns the function's own return value, then
 * discards everything — so this is the executable price with impact included,
 * for this block, through the router the transaction will actually use. A TWAP
 * would answer what the pool averaged over the last hour, which is not what the
 * visitor is about to get, and the constant-product estimator this repo uses
 * elsewhere models a V2 curve the prod pools are not.
 *
 * The failing case is the same call. When the collateral cannot cover the debt
 * the contract measures the shortfall for real and reverts with it, so one
 * simulation produces either the preview or the exact top-up — and the visitor
 * has spent no gas learning which.
 *
 * `0n` is passed deliberately as the floor: this is asking what happens with no
 * constraint at all. The floor the visitor actually signs is derived from the
 * answer, in `CloseUsingCollateral`.
 */
export async function quoteClose(positionId: bigint, account: Address): Promise<CloseQuote> {
  try {
    const { result } = await publicClient.simulateContract({
      account,
      ...lending,
      functionName: "closeUsingCollateral",
      args: [positionId, 0n],
    });
    return { kind: "ok", returned: result };
  } catch (e) {
    const shortfall = closeShortfall(e);
    if (shortfall !== undefined) return { kind: "short", shortfall };
    return { kind: "error", message: describeError(e) ?? "The quote could not be read." };
  }
}

/** The `cbShortfall` out of an `InsufficientCollateralToClose` revert, if that is what this is. */
function closeShortfall(e: unknown): bigint | undefined {
  if (!(e instanceof BaseError)) return undefined;
  const revert = e.walk((err) => err instanceof ContractFunctionRevertedError);
  if (!(revert instanceof ContractFunctionRevertedError)) return undefined;
  if (revert.data?.errorName !== "InsufficientCollateralToClose") return undefined;
  const [bps] = (revert.data.args ?? []) as readonly unknown[];
  return typeof bps === "bigint" ? bps : 0n;
}

/**
 * The live quote, refreshed while the panel showing it is open.
 *
 * Polled rather than read once, on the same 30-second beat as the market: the
 * number is a swap against a pool anyone can trade, so a quote left on screen
 * for a few minutes is a number that has quietly stopped being true — and it is
 * the number the floor is derived from.
 *
 * `hold` stops the poll. While a close is in the wallet or in a block, re-asking
 * is at best noise and at worst a quote against a position that no longer
 * exists, which would replace a working preview with "that position is already
 * closed" as the transaction succeeds.
 */
export function useCloseQuote(
  positionId?: bigint,
  account?: Address,
  hold = false
): { quote?: CloseQuote; loading: boolean; refresh: () => void } {
  const [entry, setEntry] = useState<Stamped<CloseQuote>>();
  const [tick, setTick] = useState(0);
  const id = positionId?.toString();
  const key = id && account ? `${id}:${account}:${tick}` : undefined;

  useEffect(() => {
    if (!key || positionId === undefined || !account) return;
    let live = true;
    quoteClose(positionId, account).then((data) => live && setEntry({ key, data }));
    return () => {
      live = false;
    };
  }, [key, positionId, account]);

  useEffect(() => {
    if (hold || !key) return;
    const t = window.setInterval(() => {
      if (!document.hidden) setTick((n) => n + 1);
    }, 30_000);
    return () => window.clearInterval(t);
  }, [hold, key]);

  /* Matched on the position and the account but not the tick, so a refresh
     leaves the previous answer on screen instead of blanking the preview every
     half minute. Stamped on both because a quote belongs to one loan and one
     owner — `simulateContract` runs as `account`, and the contract's owner check
     means somebody else's quote is not merely stale, it is a revert. */
  const mine = entry && id && account && entry.key.startsWith(`${id}:${account}:`) ? entry : undefined;

  return {
    quote: mine?.data,
    loading: !!key && !mine,
    refresh: useCallback(() => setTick((n) => n + 1), []),
  };
}

/**
 * A failed close, said properly.
 *
 * Sits beside `describeError` rather than inside it because both sentences it
 * adds need figures that a generic error formatter has no way to know: the $CB
 * decimals, which are read off the chain rather than assumed, and the name of
 * the coin this particular loan is locked against.
 */
export function describeCloseError(
  e: unknown,
  cbDecimals: number,
  cbSymbol: string,
  collSymbol: string
): string | undefined {
  const shortfall = closeShortfall(e);
  if (shortfall !== undefined)
    return `Selling this loan's ${collSymbol} does not raise enough ${cbSymbol} to clear the debt — it comes up ${formatAmount(shortfall, cbDecimals)} ${cbSymbol} short. Add that much to your wallet and use Repay, or add collateral and try again.`;

  /* The swap would have spent more collateral than the floor allows. The
     contract catches the failure, re-measures, finds the sale *would* have
     covered the debt, and bubbles the original error rather than reporting a
     shortfall that is not there — so this is the price having moved, not the
     position being short.

     ⚠️ TWO SPELLINGS OF ONE FAILURE. SwapRouter02 predates custom errors and
     says "Too much requested" as a string on a V3 leg; `UniswapSwapper` raises
     the typed `TooMuchRequested(needed, max)` on a V4 leg. Matching only the
     string was correct until this deployment and is now the half that never
     fires against the $CB pool. */
  if (e instanceof BaseError) {
    const revert = e.walk((err) => err instanceof ContractFunctionRevertedError);
    if (
      revert instanceof ContractFunctionRevertedError &&
      (revert.reason === "Too much requested" || revert.data?.errorName === "TooMuchRequested")
    )
      return "The pool moved while this was on its way, and closing now would leave you less collateral than you set as your floor — so nothing happened. Re-quote, or allow a wider tolerance.";
  }

  return describeError(e);
}

/**
 * A refused borrow, said properly.
 *
 * Sits beside `describeError` for the same reason `describeCloseError` does: the
 * sentence needs figures a generic formatter cannot know — the $CB decimals,
 * which are read off the chain rather than assumed. Both amounts come out of the
 * revert, so this reports the contract's own numbers at the block it refused on,
 * not the ones the page happened to be showing.
 *
 * `newDebt` is what the position's debt would have become, which is the amount
 * asked for *plus anything already owed* on a top-up. Saying that explicitly
 * matters: somebody borrowing 10 against a loan already at the cap is told about
 * the total, and a message quoting only the 10 would look like nonsense.
 */
export function describeBorrowError(
  e: unknown,
  cbDecimals: number,
  cbSymbol: string
): string | undefined {
  if (e instanceof BaseError) {
    const revert = e.walk((err) => err instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const args = (revert.data?.args ?? []) as readonly unknown[];
      const cb = (v: unknown) => (typeof v === "bigint" ? formatAmount(v, cbDecimals) : undefined);

      switch (revert.data?.errorName) {
        case "PositionDebtCapExceeded": {
          const [newDebt, cap] = [cb(args[0]), cb(args[1])];
          if (newDebt && cap)
            return `One loan may owe at most ${cap} ${cbSymbol} — a share of what the desk holds — and this would put it at ${newDebt} ${cbSymbol}. Borrow less, or open a second position for the rest.`;
          break;
        }
        /**
         * The levered buy cost more $CB than the ceiling allowed.
         *
         * ⚠️ **THE MOST LIKELY WAY A LEVERAGE TRANSACTION FAILS ON THIS
         * DEPLOYMENT**, because the $CB pool is V4 and the V4 swapper raises this
         * typed error where SwapRouter02 would have said "Too much requested" as
         * a string. Unlike the string, it carries both numbers.
         *
         * ⚠️ **BOTH FIGURES ARE IN $CB HERE AND THAT IS NOT TRUE OF THE ERROR IN
         * GENERAL.** The units are whichever token the failing leg was selling —
         * $CB for a levered open, the COLLATERAL for a close. This function is
         * only ever reached from the borrow paths, and of those only the levered
         * open swaps at all, so the denomination is safe. `describeCloseError`
         * deliberately says the same thing without figures for exactly this
         * reason.
         */
        case "TooMuchRequested": {
          const [needed, max] = [cb(args[0]), cb(args[1])];
          if (needed && max)
            return `The buy came to ${needed} ${cbSymbol} against the ${max} ${cbSymbol} ceiling this page set, so nothing happened and nothing was spent. The pool moved, or the trade was large enough to move it. Raise the slippage allowance, or use a smaller multiple.`;
          break;
        }
        /* ⚠️ TWO CASES WERE DELETED HERE, NOT MOVED.
           `InsufficientLiquidationCoverage` and `GlobalDebtCapExceeded` name
           checks this contract no longer has: the executable coverage test is a
           LEG of `maxCB` now and any failure of it arrives as `LtvTooHigh`, and
           the protocol-wide debt ceiling was removed outright along with
           `maxTotalDebtCB`. Their sentences were good ones — "that is the pool's
           depth rather than the price, and locking more of the same coin makes
           the sale bigger" was the most useful thing on this screen — which is
           exactly why leaving them in would be worse than dropping them: they
           would be told confidently, about a mechanism that is not there, to
           somebody who would then act on them. Same call this repo made when
           `StaleOracle` and `DegradedOracle` went with the oracle that raised
           them. */
      }
    }
  }
  return describeError(e);
}

// ---------------------------------------------------------------------------
// Reverts, as sentences
// ---------------------------------------------------------------------------

/**
 * Turn a failed call into something a person can act on.
 *
 * Returns `undefined` when the visitor simply closed the wallet prompt — that
 * is an answer, not an error, and putting a red box under it teaches people
 * their own choices are faults.
 */
/**
 * The `require`-string reverts this protocol's dependencies actually raise.
 *
 * None of these are CBLending's own. They come from Uniswap's pool, its
 * `TransferHelper` and SwapRouter02, all of which predate custom errors and
 * still revert with short strings — so they carry no ABI entry, cannot be added
 * to one, and arrive as `Error(string)` with the text in the arguments. Matching
 * on the text is the only thing available, which is why the strings are written
 * out here rather than decoded.
 *
 * They are worth translating because several are ordinary outcomes of what this
 * screen does, not exotic faults. `Too little received` is a levered open whose
 * fill came in under the floor `loop.ts` derived — the single most likely way a
 * leverage transaction fails, and "Error" told the visitor nothing about it.
 *
 * Anything not listed still returns the string itself. A cryptic three-letter
 * code is poor, but it is something the visitor can search for and quote to us,
 * where the word "Error" is not.
 */
function describeStringRevert(reason: string): string {
  switch (reason) {
    /* Uniswap's `observe` cannot reach back as far as it was asked to: the
       pool's buffer does not span two hours past its anchor. The remedy is
       `increaseObservationCardinalityNext` and then WAITING — a span is not
       shortened by volume — which is why this names an admin instead of
       suggesting a trade. The last time this site described an oracle fault as
       something a swap would fix, somebody traded a pool three times for
       nothing. */
    case "OLD":
      return "That pool does not have two hours of price history yet, which is the window the contract averages over. An admin has to grow its observation buffer, and it then takes hours to fill — trading will not shorten it.";
    /* SwapRouter02, exact-INPUT: the swap delivered less than `amountOutMinimum`.
       On this site that is the levered open, whose floor is derived in
       `openLeveragedSteps` from the expected buy less the pool fees and
       `SLIPPAGE_BPS`. Nothing was spent — the whole transaction reverted — so
       the honest advice is to retry or ask for less leverage, both of which
       shrink the buy and its impact. */
    case "Too little received":
      return "The buy filled worse than the floor this page set, so the whole thing was called off and nothing was spent. The pool moved, or the trade was large enough to move it. Try again, or use a smaller multiple.";
    /* SwapRouter02, exact-OUTPUT: the swap needed more input than
       `amountInMaximum`. That is `closeUsingCollateral` against the floor the
       visitor chose; `describeCloseError` says it better because it knows which
       loan, and this is the fallback for anything that reaches here instead. */
    case "Too much requested":
      return "Closing now would spend more collateral than the floor you set, so nothing happened. Re-quote, or allow a wider tolerance.";
    case "Transaction too old":
      return "This transaction sat too long before it was mined and the contract refused it. Nothing was spent — send it again.";
    /* TransferHelper. `STF` is a failed `transferFrom`, which on this site means
       the approval did not land or was spent by something else in between. */
    case "STF":
      return "The contract could not take the coin from this wallet — the approval did not land, or something else spent it first. Try again; the approval step runs before the loan.";
    case "ST":
      return "The token transfer was refused by the coin's own contract.";
    /* Pool-level codes. `LOK` is a pool mid-callback, which resolves on its own;
       `SPL` and the two amount codes mean the pool could not serve the trade at
       all, which for a memecoin pool is almost always depth. */
    case "LOK":
      return "That pool was busy with another trade in the same moment. Nothing happened — try again.";
    case "SPL":
    case "IIA":
    case "IOA":
      return "That pool could not serve a trade this size. It is the pool's depth rather than your amounts — try a smaller one.";
    default:
      /* The string itself, deliberately. It is what the contract said, and a
         visitor can quote it; "Error" is what this used to say and cannot be
         quoted, searched or acted on. */
      return reason
        ? `The contract refused this: ${reason}.`
        : "The contract refused this without saying why.";
  }
}

/** The plain-string reason of a revert, for the ones that carry no custom error. */
function revertReason(e: BaseError): string | undefined {
  const revert = e.walk((err) => err instanceof ContractFunctionRevertedError);
  return revert instanceof ContractFunctionRevertedError ? revert.reason : undefined;
}

export function describeError(e: unknown): string | undefined {
  if (e instanceof BaseError) {
    if (e.walk((err) => err instanceof UserRejectedRequestError)) return undefined;

    const revert = e.walk((err) => err instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      const name = revert.data?.errorName;
      const args = (revert.data?.args ?? []) as readonly unknown[];
      switch (name) {
        /**
         * ⚠️ **THIS NOW CARRIES TWO REFUSALS THAT USED TO BE SEPARATE, and the
         * advice has to cover both.** `maxCB` is the MINIMUM of the trailing
         * windows and what selling the whole position would executably raise, so
         * a ratio can be past the limit because the price says so OR because the
         * pool is too thin to absorb the size on the way out — the old
         * `InsufficientLiquidationCoverage`, which had its own error and is now
         * folded in here.
         *
         * That is why "lock more" is qualified. It is the right advice when the
         * window leg binds and the WRONG advice when the executable one does:
         * locking more of a shallow coin makes the eventual sale bigger, so the
         * quote gets worse and the ratio need not improve. Borrowing less always
         * works; the other half is worth a clause rather than a promise.
         */
        case "LtvTooHigh": {
          const bps = Number(args[0] ?? 0);
          return `That works out at ${(bps / 100).toFixed(2)}% — past the ${MAX_LTV}% limit. Borrow less. Locking more helps if the price is what is binding, but not if the coin's pool is too thin to sell this much through.`;
        }
        case "InsufficientCBLiquidity":
          return "The desk does not have that much $CB left to lend right now.";
        /* The numbered version lives in `describeBorrowError`, which knows the
           $CB decimals. This is the fallback for any path that reaches the
           generic formatter — worth carrying, because a bare error name is not
           a sentence, and this one refuses a borrow that looks perfectly sized
           against the inventory figure on screen. */
        case "PositionDebtCapExceeded":
          return "One loan may only owe a share of the desk's $CB, and this would be over it. Borrow less, or split it across more than one position.";
        case "CollateralDisabled":
          return "That coin is not accepted for new loans at the moment. Repaying and adding collateral still work.";
        case "DustAmount":
          return "That is below the minimum this coin can open a position with.";
        case "ZeroAmount":
        case "InvalidAmount":
          return "That amount is not something the contract will take.";
        case "NoPosition":
          return "That position is already closed.";
        case "NotPositionOwner":
          return "That position belongs to another wallet.";
        case "EnforcedPause":
          return "New borrowing is paused. Repaying, adding collateral and withdrawing still work.";
        case "InvalidPool":
        case "InvalidToken":
          return "The contract will not price that token.";
        /* The leverage slider is drawn from MIN_LEVERAGE_BPS and
           MAX_LEVERAGE_BPS read off the chain, so reaching this means those
           bounds moved after the panel opened. The figures are the contract's
           own, said as multiples because that is what the visitor picked. */
        case "LeverageOutOfBounds": {
          const bps = Number(args[0] ?? 0);
          return `${(bps / 10_000).toFixed(2)}x is outside the leverage this contract accepts. Reload the page to pick up its current limits.`;
        }
        /**
         * Nothing is configured. Not a fault in the request and not something
         * any amount can fix — the deployment simply has no policy yet, and
         * every borrow, top-up and withdrawal reverts with this until a manager
         * runs `setRiskParams`.
         *
         * This was the LIVE state of the v2 proxy when the site was pointed at
         * it, so it is a sentence somebody will actually read.
         */
        case "RiskParamsUnset":
          return "The lending contract has not been configured yet — its risk limits are unset, so it refuses every new loan. Nothing here will work until an admin sets them. Repaying and closing are unaffected.";
        /**
         * Check 2. Deliberately unnumbered, because the contract's own error is:
         * which of the six window comparisons tripped is not something a visitor
         * can do anything different about, and "come back in a minute" is the
         * whole of the useful answer.
         *
         * Worth being clear that this fires on ORDINARY volatility too, and that
         * is intended rather than a false positive — a market that is genuinely
         * moving fast is one where new debt should not be issued either.
         */
        case "MarketUnstable":
          return "The price is moving too fast right now for the contract to lend against — its short and long averages disagree by more than it allows. Nothing is wrong with the amount; try again in a few minutes.";
        /**
         * The CB pool's DEPTH is moving abnormally — the check that replaced the
         * old "has this pool been deep enough" floor.
         *
         * ⚠️ The remedy is not in the caller's hands at all, and saying so is the
         * point: this is "the market is unsettled", not "your position is too
         * big", and a visitor who reads it as the second will keep shrinking an
         * amount that was never the problem. Unlike the floor it replaced it
         * genuinely does clear on its own — depth that just arrived or just left
         * settles within the hour — so "wait" is honest advice here where it was
         * not before.
         */
        case "LiquidityUnstable":
          return `The $CB pool's depth is moving too fast right now for the contract to lend against — liquidity has arrived or left in the last few minutes. That is the market rather than your amount, and it settles on its own. Try again shortly.`;
        /* Raised by `UniswapOracle` for a V3 pool that was never initialised.
           Its two old companions, `StaleOracle` and `DegradedOracle`, are gone
           with the oracle that raised them — the windows are anchored at the
           pool's last observation now, so staleness no longer invalidates
           anything. */
        case "UninitializedPool":
          return "That pool was never initialised, so the contract cannot price it.";
        /**
         * ⚠️ **THE V4 SPELLING OF `OLD`, AND THE LIVE CONDITION ON THIS
         * DEPLOYMENT'S $CB POOL.** The window is anchored at the pool's LAST
         * observation and reaches two hours further back, so a pool last traded
         * five hours ago needs seven hours of recorded history — which is why
         * the advice is not "trade it".
         *
         * ⚠️ A trade makes this WORSE before it makes it better: it moves the
         * anchor forward, so the window reaches further back still. The only
         * thing that fixes it is the pool getting older. Saying otherwise is the
         * mistake this repo already paid for once, when somebody traded a pool
         * three times against an oracle message that suggested it.
         */
        case "TargetPredatesPool":
          return "That pool is not old enough yet — the contract averages over two hours ending at the pool's last trade, and its history does not reach back that far. It fixes itself with time; trading will not speed it up.";
        case "ObservationsUnavailable":
          return "That pool has not recorded a single price yet, so there is nothing for the contract to average. It needs its first trades before anything can be lent against it.";
        /* The hook missed a stretch it should have recorded, so any window
           crossing that gap is refused. It carries the moment the history broke,
           but the number is a timestamp rather than anything a visitor can act
           on, so it is not put in the sentence. */
        case "HistoryUnreliable":
          return "That pool has a gap in its recorded price history, and the two-hour window the contract averages over crosses it. It clears once the gap is old enough to fall outside the window.";
        /* Pool-shape refusals: the oracle was pointed at something it cannot
           read. Never the visitor's doing and never fixed by any amount. */
        case "NotWethPair":
        case "NotNativePair":
        case "NotLaunchPool":
        case "ObservationsDisabled":
          return "That pool is not one the contract can price — it is not paired the way the oracle requires, or it does not record the price history the contract needs. That is a setup problem on our side, not something your amounts can fix.";
        /**
         * A V4 pool left open to outside liquidity has no knowable depth
         * history, so the depth check cannot run and fails closed.
         *
         * ⚠️ Note where this bites: prices keep working and borrowing does not.
         * A closed pool's active liquidity is constant by construction, which is
         * the only reason the others have a history to compare against.
         */
        case "LiquidityHistoryUnavailable":
          return "The $CB pool is open to outside liquidity, so the contract cannot check how its depth has moved — and it refuses to lend without that. Nothing here will work until an admin changes it.";
        /**
         * A swap needed more input than the caller allowed.
         *
         * ⚠️ **THE TYPED V4 TWIN OF THE STRING "Too much requested".** Same
         * failure, two spellings, reached through two different branches of this
         * function depending on which AMM the leg was on — and this deployment's
         * $CB pool is V4, so this is the branch that runs here. The numbered
         * versions live in `describeCloseError` and `describeBorrowError`, which
         * know the $CB decimals.
         */
        case "TooMuchRequested":
          return "The swap would have cost more than the ceiling this page set, so nothing happened and nothing was spent. The pool moved, or the trade was big enough to move it. Try again, or allow a wider tolerance.";
        /* The collateral token's own refusals, raised inside the contract's
           `safeTransferFrom`. `approvalStep` is what should stop the first one
           ever being seen; it is decoded anyway because a wallet that approves
           less than it was asked for produces exactly this, and a raw selector
           is not something anybody can act on. */
        case "ERC20InsufficientAllowance":
          return "This wallet has not approved enough of that coin for the contract to take. Try again — the approval step runs first and should clear it.";
        case "ERC20InsufficientBalance":
          return "That is more of the coin than this wallet holds.";
        /* The numbered version of this lives in `describeCloseError`, which
           knows the $CB decimals and can therefore say how much short. This is
           the fallback for any path that reaches the generic formatter — worth
           carrying, because "the contract refused this: InsufficientCollateral-
           ToClose" is not a sentence. */
        case "InsufficientCollateralToClose":
          return "This loan's collateral will not raise enough $CB to clear its debt, so it cannot be closed this way.";
        /**
         * ⚠️ `Error` IS NOT A CONTRACT'S ERROR NAME. It is what viem calls the
         * standard `Error(string)` revert — every `require(cond, "message")` and
         * every bare string revert in Solidity — and the message is in `args[0]`,
         * not in the name.
         *
         * This case exists because its absence produced "The contract refused
         * this: Error.", which is the least useful sentence this file has ever
         * shipped: it discards the one thing the revert actually carried. Worse,
         * the `default` branch below matched it first and made the `OLD` check
         * that used to sit after this switch unreachable — a whole branch of dead
         * code that looked correct. Any string revert goes through
         * `describeStringRevert` now, and unknown ones quote the string.
         */
        case "Error":
          return describeStringRevert(revertReason(e) ?? String(args[0] ?? ""));
        /* `Panic(uint256)` — Solidity's own assertion failures: overflow,
           division by zero, a bad array index. Never the visitor's doing and
           never actionable by them, so it says so rather than printing a code. */
        case "Panic":
          return "The contract hit an internal error on this call. That is a fault on our side, not something your amounts can fix.";
        default:
          if (name) return `The contract refused this: ${name}.`;
      }
    }

    if (e.shortMessage?.toLowerCase().includes("insufficient funds"))
      return "Not enough ETH in the wallet to pay for gas.";
    return e.shortMessage || "The transaction failed.";
  }
  return "The transaction failed.";
}

// ---------------------------------------------------------------------------
// Display
// ---------------------------------------------------------------------------

/** Amounts are read, not audited: four decimals is plenty and 18 is noise. */
export function formatAmount(value: bigint, decimals: number, max = 4) {
  const n = Number(formatUnits(value, decimals));
  if (n === 0) return "0";
  if (n < 0.0001) return "<0.0001";
  return n.toLocaleString("en-US", { maximumFractionDigits: max });
}

/**
 * The same value with nothing lost — for filling a field, never for reading.
 *
 * `formatAmount` goes through a double to add thousands separators, and a double
 * holds about 15 significant digits against this chain's 18. That is invisible
 * in a summary line and wrong in an input: "Max" on a repay has to be the debt
 * to the wei, or the loan closes owing dust and stays open.
 */
export const exactAmount = (value: bigint, decimals: number) => formatUnits(value, decimals);

/**
 * A WETH value, for the sub-line under an amount.
 *
 * Significant digits rather than fixed decimals: these run from fractions of a
 * WETH down to millionths depending on the coin, and a fixed four places renders
 * most of this deployment's collateral as "0.0000". The unit is always written
 * out — an unlabelled decimal next to a token amount reads as dollars, which is
 * the one thing it is not.
 */
export function formatWeth(wei: bigint) {
  const n = Number(formatUnits(wei, 18));
  if (n === 0) return "—";
  if (n < 0.000001) return "<0.000001 WETH";
  return `${n.toLocaleString("en-US", { maximumSignificantDigits: 4 })} WETH`;
}

/**
 * An ERC-20 balance, for the Max buttons.
 *
 * Undefined while unknown and undefined on failure, which the callers treat as
 * "offer no Max" rather than "the balance is zero" — a Max button that fills in
 * 0 because a read timed out is worse than no Max button.
 */
export function useTokenBalance(token?: Address, account?: Address): bigint | undefined {
  const [entry, setEntry] = useState<{ key: string; balance: bigint }>();
  const key = token && account ? `${token}:${account}` : undefined;

  useEffect(() => {
    if (!key || !token || !account) return;
    let live = true;
    publicClient
      .readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account] })
      .then((balance) => live && setEntry({ key, balance }))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [key, token, account]);

  // Stamped like the rest: a balance belongs to one token and one account, and
  // showing the last one against a newly picked coin would put the wrong number
  // behind the Max button.
  return entry && entry.key === key ? entry.balance : undefined;
}

/** Parse a typed amount, tolerating the commas `formatAmount` puts in. */
export function parseAmount(text: string, decimals: number): bigint {
  const cleaned = text.replace(/,/g, "").trim();
  if (!cleaned || !/^\d*\.?\d*$/.test(cleaned)) return 0n;
  try {
    return parseUnits(cleaned, decimals);
  } catch {
    return 0n;
  }
}

export function useShortAddress(account?: Address) {
  return useMemo(() => (account ? `${account.slice(0, 6)}…${account.slice(-4)}` : undefined), [account]);
}

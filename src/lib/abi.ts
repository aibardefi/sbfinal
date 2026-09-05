/**
 * The slice of CBLending and CBOracle this screen actually uses, plus the ERC-20
 * calls that go with it.
 *
 * Hand-written rather than the artifact from the protocol repo, for two reasons.
 * `as const` is what lets viem infer argument and return types from the ABI
 * itself, so a typo in an argument list is a compile error rather than a revert
 * someone finds on mainnet. And a static export ships whatever it imports —
 * there is no reason to send the admin surface, the UUPS plumbing and every
 * AccessControl event to a visitor who is here to borrow.
 *
 * Every `error` below is carried deliberately: viem can only turn a revert into
 * a sentence if the error is in the ABI it was given. Drop one and that failure
 * silently degrades to "execution reverted". `describeError` in protocol.ts is
 * the other half of this.
 *
 * ⚠️ **TWO CONTRACTS NOW, AND THE SPLIT IS NOT WHERE IT WAS.** The whole
 * valuation family — `maxCB`, `maxCBView`, `windowMaxCB`,
 * `maxCollateralForExactOutput`, `checkRisksView` — left CBLending and lives on
 * CBOracle, reached as `(lending, cToken, …)`. Checked by selector against the
 * deployed bytecode: the old one-argument shapes are ABSENT from the
 * implementation, so a stale call reverts with empty data and names nothing.
 * `ltv` and `ltvView` stayed on the lending contract, because they take a
 * position id.
 */

import type { Address } from "viem";

// ---------------------------------------------------------------------------
// A pool is a struct now
// ---------------------------------------------------------------------------

/**
 * `UniswapOracle.PoolRef` — the shape every pricing read and every swap leg is
 * addressed by.
 *
 * ⚠️ **THIS REPLACED A BARE `address` EVERYWHERE, AND THE OLD SHAPE STILL
 * COMPILES AGAINST NOTHING.** `quoteTrailing(pool, amount, base, quote)` is gone;
 * it is `quoteTrailing(ref, amount)` now, and the token pair is implied by the
 * pool rather than passed. There is no partial migration to be caught at build
 * time — an address where a struct belongs is an ABI encoding error at call
 * time, which surfaces as a failed read and not as a type error.
 *
 * One of the two branches is dead per pool and the unused field is ignored:
 * V3 names a WETH-paired pool by address, V4 names a native-paired CBLaunch pool
 * by its entire `PoolKey`. Nothing may reconstruct a `PoolRef` from parts — read
 * it from `cbPool()` or `collateralConfigs().pool` and pass it through whole.
 */
export type PoolRef = {
  /** `Amm`: 0 = V3, 1 = V4. Use `AMM_V3` / `AMM_V4` rather than the literals. */
  amm: number;
  /** V3 only. `0x0` on a V4 ref. */
  v3Pool: Address;
  /** V4 only. `currency0` is the zero address (native ETH); the token is
      always `currency1`. All zeroes on a V3 ref. */
  v4Key: {
    currency0: Address;
    currency1: Address;
    fee: number;
    tickSpacing: number;
    hooks: Address;
  };
};

export const AMM_V3 = 0;
export const AMM_V4 = 1;

/**
 * The fee tier that actually applies to a pool, in hundredths of a bip.
 *
 * ⚠️ **`collateralConfigs().poolFee` AND `cbPoolFee()` ARE ZERO ON A V4 POOL,
 * AND ZERO IS NOT A FEE.** The contract validates it that way on purpose — on
 * V4 the fee lives inside the `PoolKey` and the router argument is meaningless —
 * so anything that reads those fields as "the fee" computes a swap cost of
 * nothing for every V4 pool. On this deployment the CB pool IS V4 at 1%, so that
 * mistake is not hypothetical: it would tell the leverage sheet the buy is free.
 *
 * The separate `poolFee` field still has to be passed to the contract's own
 * quoting calls verbatim — it is the V3 router argument and the contract ignores
 * it on V4. This is for arithmetic on THIS side only.
 */
export const poolFeeOf = (ref: PoolRef, poolFee: number) =>
  ref.amm === AMM_V4 ? ref.v4Key.fee : poolFee;

/* The ABI fragments for the two structs, written once. A second copy of a
   nested tuple is the kind of thing that drifts by one field and then decodes
   silently wrong, so every entry below spreads these rather than repeating
   them. */
const poolKeyComponents = [
  { name: "currency0", type: "address" },
  { name: "currency1", type: "address" },
  { name: "fee", type: "uint24" },
  { name: "tickSpacing", type: "int24" },
  { name: "hooks", type: "address" },
] as const;

const poolRef = {
  type: "tuple",
  components: [
    { name: "amm", type: "uint8" },
    { name: "v3Pool", type: "address" },
    { name: "v4Key", type: "tuple", components: poolKeyComponents },
  ],
} as const;

/**
 * `RiskParams` — the tunable limits, one switch per switchable check, and the
 * three quoters.
 *
 * ⚠️ **`quoterV4` IS NEW AND IT IS THE LAST FIELD.** A decoder built for the
 * eight-field struct does not fail on this — it reads eight fields off a
 * nine-field encoding and returns plausible values, which is the worst shape a
 * mismatch takes. It is the quoter for every V4 hop, gate and `…View` reading
 * alike, and on this deployment the CB pool is V4, so it is not optional in
 * practice however optional it is in the type.
 *
 * ⚠️ `isConfigured` is forced true by the setter, so it cannot read false on a
 * deployment somebody configured. `riskParams()` REVERTS `RiskParamsUnset` when
 * nothing has been set rather than handing back a struct of zeros — because
 * those zeros read as "a manager turned every optional check off" when the truth
 * is "this does not work yet", and the two want opposite responses. That is why
 * `riskParamsSet()` could be deleted rather than replaced.
 */
const riskParamsComponents = [
  { name: "isConfigured", type: "bool" },
  /** The GATE's quoter, reached by CALL — a QuoterV2 works. V3 hops only. */
  { name: "quoter", type: "address" },
  /** The `…View` readings' quoter, reached by STATICCALL, so it must be a
      `ViewQuoterV3`. Optional and validated nowhere. V3 hops only. */
  { name: "viewQuoter", type: "address" },
  { name: "marketStabilityEnabled", type: "bool" },
  { name: "maxDeviationBps", type: "uint16" },
  { name: "liquidationCoverageEnabled", type: "bool" },
  { name: "historicalLiquidityEnabled", type: "bool" },
  { name: "historicalLiquidityDeviationBps", type: "uint16" },
  /** Every V4 hop, gate and readings alike — a `ViewQuoterV4` is `view`, so one
      quoter serves both where V3 needs two. */
  { name: "quoterV4", type: "address" },
] as const;

// ---------------------------------------------------------------------------
// Errors a pool read can raise
// ---------------------------------------------------------------------------

/**
 * Why a pool cannot be read, on either AMM.
 *
 * ⚠️ **THE V4 HALF OF THIS LIST IS NEW AND ONE OF THEM IS LIVE RIGHT NOW.**
 * `TargetPredatesPool` is what the CB pool answers on this deployment today, and
 * a site without it in its ABI shows "execution reverted" for a condition it
 * could have explained in a sentence.
 *
 * ⚠️ **`OLD` HAS NO V4 EQUIVALENT AND STILL HAS NO ABI ENTRY.** On V3 the
 * buffer-too-short failure is a bare `Error(string)` from Uniswap's own
 * `observe`, matched on the reason text. On V4 the CBLaunch hook raises typed
 * errors instead, so the same condition arrives two completely different ways
 * depending on which AMM the pool is on. `priceGapOf` and `gateOf` in
 * protocol.ts have to catch both, and testing only one is how this looks fixed
 * while half the pools still say nothing.
 *
 * Shared between both ABIs below because a gated write reverts through the
 * lending contract while a price read reverts through the oracle, and it is the
 * same failure either way — the inner selector is what arrives, whichever
 * address was called.
 */
const poolErrors = [
  // --- V3 -----------------------------------------------------------------
  /** The pool was never initialised — `observationCardinality` is 0. */
  { type: "error", name: "UninitializedPool", inputs: [] }, // 0x33340886
  /** Neither side of the pool is WETH, so it cannot price anything in ETH. */
  { type: "error", name: "NotWethPair", inputs: [] }, // 0xabefc5dc

  // --- V4 -----------------------------------------------------------------
  /**
   * The window reaches back before the pool's first observation.
   *
   * ⚠️ **THE V4 `OLD`, AND THE CB POOL RAISES IT ON THIS DEPLOYMENT TODAY.**
   * Windows are anchored at the pool's LAST observation, so the 2h read starts
   * from there and goes back two more hours — a pool last traded five hours ago
   * needs seven hours of history, not two. The remedy is time and only time; a
   * trade makes it worse, by moving the anchor further from the pool's birth.
   */
  { type: "error", name: "TargetPredatesPool", inputs: [] }, // 0x5f0414bf
  /** The hook has recorded nothing at all for this pool. */
  { type: "error", name: "ObservationsUnavailable", inputs: [] }, // 0x4d98d022
  /** The window spans a stretch the hook failed to record. Carries the moment
      the history broke, so the wait is knowable rather than open-ended. */
  { type: "error", name: "HistoryUnreliable", inputs: [{ name: "brokenAt", type: "uint40" }] }, // 0x6c3e32c0
  /** `currency0` is not native ETH — not a pool this oracle can read. */
  { type: "error", name: "NotNativePair", inputs: [] }, // 0xf57732fa
  /** Not a CBLaunch pool: the wrong hook, or one the launcher never configured. */
  { type: "error", name: "NotLaunchPool", inputs: [] }, // 0xa3dffa51
  /** A CBLaunch pool with its observations switched off. Nothing to average. */
  { type: "error", name: "ObservationsDisabled", inputs: [] }, // 0xe661d4fb
  /**
   * A V4 pool open to outside liquidity has no depth history to check.
   *
   * ⚠️ Raised by the DEPTH check, not by a price read, so it blocks borrowing
   * while prices keep working — and it is an operator condition with no remedy
   * on the borrower's side at all. A closed pool's active liquidity is constant
   * by construction, which is why one has a history and the other cannot.
   */
  { type: "error", name: "LiquidityHistoryUnavailable", inputs: [] }, // 0x744aa15c
] as const;

/**
 * The gate's own refusals, raised by `CBOracle` and bubbled by CBLending.
 *
 * Shared for the same reason as `poolErrors`: `maxCB` and `checkRisksView` are
 * called on the oracle directly, while `openPosition` reaches the identical code
 * through the lending contract.
 */
const riskErrors = [
  /**
   * Check 1, the only one about an amount. Carries the POST-state ratio.
   *
   * ⚠️ It now covers TWO refusals that used to be separate: `maxCB` is the
   * MINIMUM of the trailing windows and what selling the position would
   * executably raise, so a ratio can fail because the price says so OR because
   * the pool is too thin to absorb the size on the way out. The old
   * `InsufficientLiquidationCoverage` is declared by the contract and raised by
   * nothing — deliberately absent here.
   */
  { type: "error", name: "LtvTooHigh", inputs: [{ name: "ltvBps", type: "uint256" }] }, // 0x3f5142a5
  /** Check 2. Deliberately bare — which of the six window comparisons tripped is
      not something a visitor can act on differently. */
  { type: "error", name: "MarketUnstable", inputs: [] }, // 0xc2eaeb11
  /**
   * Check 3: the CB pool's DEPTH is moving abnormally — one of live / 5m / 30m /
   * 2h disagrees with the next by more than `historicalLiquidityDeviationBps`.
   *
   * ⚠️ Replaced a FLOOR (`minHistoricalLiquidity`) and asks a different question.
   * The harmonic mean the accumulator produces is violently asymmetric: a
   * one-second spike UP moves a 5-minute reading 0.3%, a one-second DIP moves it
   * by a factor of thirty million. Means ignore spikes and are dominated by
   * dips, so a floor only ever stopped just-in-time liquidity indirectly. The
   * LIVE leg is what makes the replacement work.
   */
  { type: "error", name: "LiquidityUnstable", inputs: [] }, // 0x07c77b8c
  /**
   * `setRiskParams` has never run. **This is the live state of the current
   * deployment**, so it is not a theoretical entry: every open, borrow and
   * withdrawal reverts with it, and `riskParams()` itself raises it, which is
   * how `loadMarket` knows to say so before the visitor fills anything in.
   */
  { type: "error", name: "RiskParamsUnset", inputs: [] }, // 0xc6d62081
  { type: "error", name: "InvalidRiskParams", inputs: [] }, // 0x09ef3c1f
  /** The token is not configured as collateral — `riskContext` refuses to build
      a context for it. Also what an unwhitelisted coin answers. */
  { type: "error", name: "InvalidPool", inputs: [] }, // 0x2083cd40
] as const;

// ---------------------------------------------------------------------------
// CBLending
// ---------------------------------------------------------------------------

export const lendingAbi = [
  // --- reads -------------------------------------------------------------
  {
    type: "function",
    name: "collateralTokens",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address[]" }],
  },
  /**
   * One collateral's configuration.
   *
   * ⚠️ **THE RETURN SHAPE CHANGED TWICE OVER.** It is an explicit view returning
   * a STRUCT now — one tuple output, not four flat ones — and its first field is
   * itself a nested `PoolRef` where an `address` used to be. A decoder built for
   * the old flat shape does not merely mis-name a field; it cannot decode the
   * bytes at all.
   *
   * `poolFee` is the V3 router argument and is **0 on a V4 pool**, where the fee
   * lives in the key. Pass it to the contract's own quoting calls verbatim; use
   * `poolFeeOf` for any arithmetic on this side.
   */
  {
    type: "function",
    name: "collateralConfigs",
    stateMutability: "view",
    inputs: [{ name: "cToken", type: "address" }],
    outputs: [
      {
        type: "tuple",
        components: [
          { ...poolRef, name: "pool" },
          { name: "poolFee", type: "uint24" },
          { name: "enabled", type: "bool" },
          { name: "minCollateralAmount", type: "uint128" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "availableCB",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  /**
   * The tunable limits and the switches, in one read. See `riskParamsComponents`
   * for what changed and why the revert is the answer.
   */
  {
    type: "function",
    name: "riskParams",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "tuple", components: riskParamsComponents }],
  },
  /**
   * Total outstanding CB debt across every open position.
   *
   * A ledger, not a derived figure, and it must not be reconstructed from
   * balances: a donation raises the CB balance without touching debt, and a
   * bad-debt close retires a loan that was never repaid.
   */
  {
    type: "function",
    name: "totalDebtCB",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  /**
   * The CB pool, as a `PoolRef`.
   *
   * ⚠️ **NO LONGER AN ADDRESS.** An explicit view rather than a generated
   * getter, because an automatic one would drop the nested `PoolKey` — so the
   * shape here is the whole struct or nothing. Read it and hand it to the oracle
   * whole; there is no address in it to write down on a V4 deployment, and the
   * CB pool on this one is V4.
   */
  { type: "function", name: "cbPool", stateMutability: "view", inputs: [], outputs: [poolRef] },
  /** ⚠️ **0 ON A V4 POOL**, which this deployment's CB pool is. The V3 router
      argument, not "the fee" — see `poolFeeOf`. */
  { type: "function", name: "cbPoolFee", stateMutability: "view", inputs: [], outputs: [{ type: "uint24" }] },
  /* Both `pure` on this implementation — constants in the swapper library rather
     than storage. Read anyway: they are what the mirrors have to be pointed at,
     and a manifest that disagrees with the contract is the drift this repo keeps
     paying for. */
  { type: "function", name: "WETH", stateMutability: "pure", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "router", stateMutability: "pure", inputs: [], outputs: [{ type: "address" }] },
  /** The pricing engine the gate itself calls. Set once at `initialize`, no
      setter — so this is the one address that cannot drift from the contract. */
  { type: "function", name: "oracle", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "BPS", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "positionsOf",
    stateMutability: "view",
    inputs: [{ name: "owner", type: "address" }],
    outputs: [{ type: "uint256[]" }],
  },
  {
    type: "function",
    name: "positions",
    stateMutability: "view",
    inputs: [{ name: "positionId", type: "uint256" }],
    outputs: [
      { name: "owner", type: "address" },
      { name: "cToken", type: "address" },
      { name: "collateralAmount", type: "uint128" },
      { name: "debtCB", type: "uint128" },
    ],
  },
  /**
   * A position's loan-to-value in basis points — its debt as a fraction of
   * `maxCB`, the same valuation the gate divides against.
   *
   * ⚠️ **ONE OF THE TWO THAT DID NOT MOVE TO THE ORACLE**, because it takes a
   * position id and the position lives here. Everything that takes a `cToken`
   * and an amount did move.
   *
   * There is one ratio: `liquidationLtv` and `isLiquidatable` are gone, and
   * `closeUsingCollateral` tests a liquidator with the same division this
   * reports — so the colour, the risk word and the 90 mark on every ruler are
   * computed from the ratio that actually decides liquidation.
   *
   * Rounds UP, so a position on a boundary reads as over rather than under. 0
   * for a position with no debt; `type(uint256).max` when the collateral prices
   * to nothing.
   *
   * ⚠️ NON-`view`, because `maxCB`'s executable leg reaches a quoter that quotes
   * by executing. Read with a simulate, or use `ltvView`.
   */
  {
    type: "function",
    name: "ltv",
    stateMutability: "nonpayable",
    inputs: [{ name: "positionId", type: "uint256" }],
    outputs: [{ type: "uint256" }],
  },
  /**
   * `ltv` as a STATICCALL — same position, same valuation, same rounding, and
   * therefore the same number. This is what the position list reads: a plain
   * `eth_call` per position that viem folds into the multicall batch.
   *
   * Inherits the condition every `…View` twin has: it needs the view quoters.
   * On a V3 hop that is `viewQuoter`, which is optional and unset here; on a V4
   * hop it is `quoterV4`. Unset, this reverts `RiskParamsUnset` while the gate
   * carries on working.
   */
  {
    type: "function",
    name: "ltvView",
    stateMutability: "view",
    inputs: [{ name: "positionId", type: "uint256" }],
    outputs: [{ type: "uint256" }],
  },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "CB", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  /** ⚠️ A `view` that FORWARDS to `oracle().MAX_LTV_BPS()` — it is the oracle's
      constant, not a local one. 8000 on this deployment. */
  { type: "function", name: "MAX_LTV_BPS", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "LIQ_THRESHOLD_BPS",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },

  // --- writes ------------------------------------------------------------
  {
    type: "function",
    name: "openPosition",
    stateMutability: "nonpayable",
    inputs: [
      { name: "cToken", type: "address" },
      { name: "collateralAmount", type: "uint256" },
      { name: "borrowAmount", type: "uint256" },
    ],
    outputs: [{ name: "positionId", type: "uint256" }],
  },
  {
    type: "function",
    name: "addCollateral",
    stateMutability: "nonpayable",
    inputs: [
      { name: "positionId", type: "uint256" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "withdrawCollateral",
    stateMutability: "nonpayable",
    inputs: [
      { name: "positionId", type: "uint256" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  /**
   * A levered open, in one transaction, inside the lending contract itself.
   *
   * Borrows CB against the seed, spends it buying more of the same collateral,
   * and books the two together as one position. Nothing is handed back — the
   * borrowed CB leaves as collateral, which is the entire point. A screen that
   * shows a "$CB handed back" line is describing the loop this replaced.
   *
   * ⚠️ **THE SELECTOR IS UNCHANGED (`f8f6e558`) ACROSS THIS REDEPLOY AND SO IS
   * THE ARGUMENT LIST**, which is worth stating because the last two things this
   * function did were change its fourth argument's MEANING without changing its
   * shape. The fourth is `maxDebtCB`: a MAXIMUM of $CB the buy may cost. It was
   * `minCollateralOut` two deployments ago, a MINIMUM of collateral, and both are
   * `uint256` — so nothing in the ABI, the selector or the type system catches a
   * caller that kept the old one. Verified against this implementation's source,
   * not just its selector.
   *
   * ⚠️ **THE BUY IS EXACT-OUTPUT, so the cost lands on the DEBT.** Seed 10 at
   * 4.5x and the position holds EXACTLY 45 and owes whatever the buy charged. So
   * it rests at `(L-1)(1+c)/L`, not `(L-1)/L` — both look right and they disagree
   * by enough to offer a multiple that reverts. `projectLeverage` in `loop.ts` is
   * that arithmetic.
   *
   * ⚠️ **SLIPPAGE IS THE CALLER'S.** `maxSlippageBps` is gone from the contract
   * and is not coming back: no constant large enough to clear the round-trip fee
   * leaves the top of the range reachable, and the right number depends on the
   * fee tiers of whatever is whitelisted. It is safe to hand over because the cap
   * bounds only what the BORROWER is willing to owe — the post-state checks
   * protect the protocol whatever the fill.
   *
   * ⚠️ `MAX_LEVERAGE_BPS` is 45_000 but that is a CAP, not a promise: the
   * reachable ceiling is a property of whatever pools are whitelisted, so the
   * sheet warns from the live projection rather than from the bound.
   */
  {
    type: "function",
    name: "openLeveragedPosition",
    stateMutability: "nonpayable",
    inputs: [
      { name: "cToken", type: "address" },
      { name: "collateralAmount", type: "uint256" },
      { name: "leverageBps", type: "uint256" },
      /** ⚠️ A CEILING ON THE DEBT, IN $CB — not a floor on the collateral. See
          the reversal warning above. 0 means "spend nothing", which reverts. */
      { name: "maxDebtCB", type: "uint256" },
    ],
    outputs: [{ name: "positionId", type: "uint256" }],
  },
  /* The bounds on that multiple, read rather than written down — the UI draws a
     slider between them, and a slider whose ends disagree with the contract is a
     control that offers a revert. 10_001 and 45_000 on this deployment. */
  {
    type: "function",
    name: "MIN_LEVERAGE_BPS",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "MAX_LEVERAGE_BPS",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  /**
   * The concentration limit: 2_000, so one position's **total** debt may never
   * exceed 20% of the $CB the contract holds at the moment it borrows.
   *
   * Three properties the UI has to respect, all from the contract's own note.
   * It is measured on the **total**, not on the borrow — topping up a loan is
   * checked as `existing debt + this borrow`, so the room on an open position is
   * the cap minus what it already owes. It is measured against the balance
   * **before** the $CB leaves, which makes it self-tightening: every loan shrinks
   * the inventory the next one is measured against. And it binds **only at borrow
   * time** — a position whose debt later exceeds 20% of a drained inventory is
   * untouched and every exit stays open, so nothing here belongs anywhere near
   * repay, add, withdraw or close.
   */
  {
    type: "function",
    name: "MAX_POSITION_DEBT_BPS",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "borrowCB",
    stateMutability: "nonpayable",
    inputs: [
      { name: "positionId", type: "uint256" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "repay",
    stateMutability: "nonpayable",
    inputs: [
      { name: "positionId", type: "uint256" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [],
  },
  /**
   * Close a position by selling its own collateral for exactly the $CB it owes.
   *
   * The exit for a levered loan. Someone who levered one coin into 4.5 times the
   * exposure owes $CB they have never held, and without this their only ways out
   * would be to buy the debt on the market or wait for a liquidator.
   *
   * Two properties matter to the screen calling it.
   *
   * It **reads no oracle on the owner's path**. Debt and collateral come from
   * storage and the price bound comes from the caller, which makes it a third
   * oracle-free exit beside `repay` and `addCollateral` — so a pool that cannot
   * serve two hours of history can never trap a borrower. Only a LIQUIDATOR's
   * call reads a price, to check the 90% trigger.
   *
   * And it is **quotable by simulation**. `outputs` is not decoration: an
   * `eth_call` runs the real swap against real pool state and hands back the
   * collateral the owner would keep, then throws the state away. That is the
   * executable price with impact included. The same call answers the failure
   * case, reverting `InsufficientCollateralToClose` with the exact $CB top-up
   * needed — measured by really selling, not quoted from a price.
   *
   * `minCollateralToReceive` is a floor on what survives, not a Uniswap-shaped
   * cap on what is spent — the contract does the subtraction. Zero is legal and
   * is what the quote passes to learn the unconstrained outcome.
   */
  {
    type: "function",
    name: "closeUsingCollateral",
    stateMutability: "nonpayable",
    inputs: [
      { name: "positionId", type: "uint256" },
      { name: "minCollateralToReceive", type: "uint256" },
    ],
    outputs: [{ name: "collateralReturned", type: "uint256" }],
  },

  // --- errors, so a revert can be read ------------------------------------
  //
  // The trailing `// 0x…` is the 4-byte selector that leads the revert data —
  // what an explorer, `cast`, or viem itself shows when it has no ABI to decode
  // against, and what you have to search for when somebody reports "reverted
  // with the following signature: 0x…".
  //
  // ⚠️ THEY WERE GENERATED FROM THIS ABI, NOT TYPED. Every hand-computed
  // selector in this repo's history was wrong at least once, and a wrong one is
  // worse than none: it reads as a fact and sends whoever trusts it looking in
  // the wrong place. Regenerate rather than edit, with `toFunctionSelector` over
  // the plain signature `Name(type,type)` — argument NAMES excluded, and NO
  // `error ` prefix, which produces a different hash and looks just as
  // plausible.
  //
  // A selector here is only a claim about THIS file. Whether the contract can
  // actually raise it is a separate question, answered by looking for the
  // selector in the deployed implementation's bytecode.
  { type: "error", name: "ZeroAddress", inputs: [] }, // 0xd92e233d
  { type: "error", name: "ZeroAmount", inputs: [] }, // 0x1f2a2005
  { type: "error", name: "InvalidAmount", inputs: [] }, // 0x2c5211c6
  { type: "error", name: "InvalidToken", inputs: [] }, // 0xc1ab6dc1
  { type: "error", name: "CollateralDisabled", inputs: [] }, // 0x02e2d6e6
  { type: "error", name: "NoPosition", inputs: [] }, // 0xabf0f034
  { type: "error", name: "NotPositionOwner", inputs: [] }, // 0x70d645e3
  { type: "error", name: "DustAmount", inputs: [] }, // 0x1d25e4d7
  /* Raised by `openLeveragedPosition` for a multiple outside 10_001…45_000.
     Kept decodable rather than guarded against in the UI: the slider is drawn
     from the contract's own bounds, so reaching this means those bounds moved
     under us, and the right answer to that is the contract's sentence and not a
     stale clamp. */
  { type: "error", name: "LeverageOutOfBounds", inputs: [{ name: "bps", type: "uint256" }] }, // 0x624598a7
  /* ⚠️ RAISED BY `closeUsingCollateral`, WHICH THIS SITE CALLS — but only on the
     LIQUIDATOR's branch. `liquidate` does not exist as its own function: the
     owner's exit and the forced close are one selector, separated by who calls.
     An owner is ungated and reads no price, which is the property that keeps an
     unreadable pool from trapping a borrower; a keeper is refused below
     `LIQ_THRESHOLD_BPS`. So a visitor closing their own loan can never see this,
     and it is carried anyway because the two paths share a selector. */
  { type: "error", name: "NotLiquidatable", inputs: [{ name: "ltvBps", type: "uint256" }] }, // 0x4fd4b9f7
  {
    type: "error",
    name: "InsufficientCBLiquidity", // 0x78834e94
    inputs: [
      { name: "requested", type: "uint256" },
      { name: "available", type: "uint256" },
    ],
  },
  /**
   * The 20% concentration limit, refused — see `MAX_POSITION_DEBT_BPS`.
   *
   * `newDebt` is what the position's debt *would* become, not the amount asked
   * for, and `cap` is 20% of the inventory as it stood at that block. Both are
   * $CB amounts, so saying them needs the decimals — which is why the sentence
   * with figures in it lives in `describeBorrowError` beside the reads that know
   * them, and `describeError` carries only the wordless version.
   */
  {
    type: "error",
    name: "PositionDebtCapExceeded", // 0x3231c16b
    inputs: [
      { name: "newDebt", type: "uint256" },
      { name: "cap", type: "uint256" },
    ],
  },
  /**
   * `closeUsingCollateral` could not raise the debt from the collateral, and
   * says how much $CB short it came.
   *
   * The number is measured, not estimated: the failure path really sells the
   * collateral, reads what it fetched, and then reverts, which discards the sale
   * along with everything else. What arrives here is exact for that block, price
   * impact included, and directly actionable — top up by this much and `repay`
   * closes the position.
   */
  { type: "error", name: "InsufficientCollateralToClose", inputs: [{ name: "cbShortfall", type: "uint256" }] }, // 0x8dabc83b
  /**
   * A swap needed more input than the caller allowed.
   *
   * ⚠️ **NEW, AND IT IS THE V4 SPELLING OF A FAILURE THAT USED TO ARRIVE AS THE
   * STRING "Too much requested".** SwapRouter02 predates custom errors and still
   * reverts with text on a V3 leg; `UniswapSwapper` raises this typed error on a
   * V4 leg. Both mean the same thing and reach the visitor through different
   * branches of `describeError` — testing one proves nothing about the other.
   *
   * On this deployment the CB pool is V4, so this is the shape a levered open
   * takes when the buy costs more than `maxDebtCB`: **the single most likely way
   * a leverage transaction fails here.** It carries both figures, which is more
   * than the string ever did.
   */
  {
    type: "error",
    name: "TooMuchRequested", // 0x79cb628f
    inputs: [
      { name: "needed", type: "uint256" },
      { name: "max", type: "uint256" },
    ],
  },
  { type: "error", name: "EnforcedPause", inputs: [] }, // 0xd93c0665

  /* The gate's refusals and every way a pool can fail to be read. Declared once
     above and shared with `oracleAbi`, because the same revert arrives from
     whichever of the two addresses was called. */
  ...riskErrors,
  ...poolErrors,

  /**
   * OpenZeppelin's own ERC-20 errors, which the collateral token raises inside
   * the contract's `safeTransferFrom` — so they arrive from the lending contract
   * and are indistinguishable from its own reverts without these entries.
   *
   * Carried because they are the two most likely failures of a real open, and
   * without them both degrade to a raw selector: `0xfb8f41b2` is what a levered
   * open reverts with when the approval has not landed, which is a state every
   * first-time visitor passes through. `approvalStep` is meant to prevent it and
   * a wallet that silently approves less than asked defeats that.
   */
  {
    type: "error",
    name: "ERC20InsufficientAllowance", // 0xfb8f41b2
    inputs: [
      { name: "spender", type: "address" },
      { name: "allowance", type: "uint256" },
      { name: "needed", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "ERC20InsufficientBalance", // 0xe450d38c
    inputs: [
      { name: "sender", type: "address" },
      { name: "balance", type: "uint256" },
      { name: "needed", type: "uint256" },
    ],
  },
] as const;

/**
 * Standard ERC-20, minus everything this screen has no business calling.
 *
 * `symbol` and `name` are declared as `string`. Some older tokens return a
 * fixed `bytes32` instead and will fail to decode — the metadata read in
 * protocol.ts treats that as "unknown symbol" rather than letting one odd token
 * take the whole collateral list down with it.
 */
export const erc20Abi = [
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;

// ---------------------------------------------------------------------------
// CBOracle
// ---------------------------------------------------------------------------

/**
 * `CBOracle` — the pricing and risk engine, and now the home of every reading
 * this screen sizes anything from.
 *
 * ⚠️ **IT IS NOT A MIRROR ANY MORE, AND THAT REVERSES TWO DEPLOYMENTS OF
 * WARNINGS IN THIS FILE.** CBLending used to carry its own inlined copy of the
 * pricing library and this contract was a read-only shadow of it that agreed
 * only while both were compiled from one commit. Now the lending contract CALLS
 * it: `_riskOracle()` is what every gate runs through, the address is set once at
 * `initialize` with no setter, and this site reads that address back off the
 * proxy. There is no second copy left to disagree.
 *
 * ⚠️ **THE `(lending, cToken, …)` OVERLOADS ARE THE ONES TO CALL.** Every
 * reading below also exists taking a whole `RiskContext` struct, which the
 * caller would have to assemble from `riskParams()`, `cbPool()`, `cbPoolFee()`
 * and `collateralConfigs()` — four reads to rebuild something the lending
 * contract publishes in one. These fetch it themselves via
 * `IRiskContextSource(lending).riskContext(cToken)`, so the context the reading
 * uses is the context the gate would use, at the same block. Only the
 * three-argument forms are declared here, which also means viem never has an
 * overload to resolve.
 *
 * Stateless: no owner, no storage, no upgrade. A change is a new deployment and
 * a new CBLending, which is exactly what just happened.
 */
export const oracleAbi = [
  /**
   * **The most $CB this much collateral converts to — the FULL 100% value, and
   * the one valuation the gate itself divides against.**
   *
   * The entry rule is literally `debtCB > maxCB(...) * MAX_LTV_BPS / BPS` and
   * nothing else, so a borrow ceiling is arithmetic on this number rather than a
   * separate question that had to be asked of a lens.
   *
   * It is the MINIMUM of two independent valuations, and that is the whole
   * design: `windowMaxCB`, the recorded-history leg no single transaction can
   * move but a patient attacker can, and the executable quote that walks the live
   * curve and pays both pool fees and the price impact of the size — which a
   * patient attacker cannot fake but a single transaction can move. Neither is
   * sufficient alone.
   *
   * ⚠️ **IT IS NOT A BORROWABLE AMOUNT.** It is the debt that would sit at
   * exactly 100% LTV, and the gate refuses anything over 80% — so passing this
   * figure to a borrow is ALWAYS rejected. It is 125% of the most that could ever
   * be lent against the same collateral.
   *
   * ⚠️ NON-`view`, because the executable leg may quote through a QuoterV2, which
   * quotes by executing the swap and reverting with the answer. Still perfectly
   * `eth_call`-able — every call to it from this site is a simulate, never a
   * write.
   */
  {
    type: "function",
    name: "maxCB",
    stateMutability: "nonpayable",
    inputs: [
      { name: "lending", type: "address" },
      { name: "cToken", type: "address" },
      { name: "collateralAmount", type: "uint256" },
    ],
    outputs: [{ type: "uint256" }],
  },
  /**
   * `maxCB`, reached with a STATICCALL — so it is `view`, and so it batches.
   *
   * Same two legs, same minimum, same number. The only difference is which
   * quoter the executable leg reaches: `viewQuoter` on a V3 hop instead of
   * `quoter`, and `quoterV4` on a V4 hop, which is the same contract either way
   * because a `ViewQuoterV4` is already `view`.
   *
   * ⚠️ **IT INHERITS ONE CONDITION `maxCB` DOES NOT: THE VIEW QUOTER MUST BE
   * SET.** `viewQuoter` is optional and validated nowhere. Unset, this reverts
   * `RiskParamsUnset` while `maxCB` carries on answering — so anything that must
   * not fail reads the non-view one. **Unverified on this deployment**: nothing
   * is configured yet, so the two could not be checked against each other the way
   * the previous deployment's pair were.
   */
  {
    type: "function",
    name: "maxCBView",
    stateMutability: "view",
    inputs: [
      { name: "lending", type: "address" },
      { name: "cToken", type: "address" },
      { name: "collateralAmount", type: "uint256" },
    ],
    outputs: [{ type: "uint256" }],
  },
  /**
   * The trailing-window leg of `maxCB` on its own — what this much collateral is
   * worth in CB on the oracle's recorded history, with nothing executable in it.
   *
   * Carried because it is the leg that is LINEAR in the amount, which is the
   * property the ruler needs: the quote is a `mulDiv`, so one reading scales
   * locally to any amount and the ruler moves without an RPC call per pixel. The
   * executable leg has no such property — it is concave and falls with size —
   * which is exactly why the Max button asks `maxCB` for the real figure instead
   * of scaling this one.
   *
   * `windowMaxCB >= maxCB` ALWAYS, with equality when the executable leg is
   * switched off or simply is not the binding one.
   */
  {
    type: "function",
    name: "windowMaxCB",
    stateMutability: "view",
    inputs: [
      { name: "lending", type: "address" },
      { name: "cToken", type: "address" },
      { name: "collateralAmount", type: "uint256" },
    ],
    outputs: [{ type: "uint256" }],
  },
  /**
   * **The collateral that must be SOLD to raise exactly `cbAmount` of CB**, along
   * `cToken -> WETH -> CB`. The exact inverse of `maxCB`'s executable leg, on the
   * same curve and in the same direction.
   *
   * This is the one function that makes a withdrawal sizeable without a search.
   * "How much collateral must this position keep" is not answerable by dividing
   * `maxCB` — price impact makes the executable leg non-linear, so there is no
   * arithmetic inverse — and this asks the quoter the question backwards instead.
   *
   * ⚠️ **"max" MATCHES ITS SIBLINGS RATHER THAN DESCRIBING THE NUMBER. It is a
   * COST, not a bound**: exactly what the route would charge, not an amount that
   * may be spent up to.
   *
   * ⚠️ It is the opposite trade from `maxCollateralForExactInput` despite the
   * near-identical name. Fees push this answer UP and that one DOWN, so the two
   * straddle the naive price by roughly a fee each way and substituting one for
   * the other understates a collateral requirement by that much.
   */
  {
    type: "function",
    name: "maxCollateralForExactOutput",
    stateMutability: "nonpayable",
    inputs: [
      { name: "lending", type: "address" },
      { name: "cToken", type: "address" },
      { name: "cbAmount", type: "uint256" },
    ],
    outputs: [{ type: "uint256" }],
  },
  /** `maxCollateralForExactOutput` as a STATICCALL, so it batches. Same caveat as
      `maxCBView`: it needs the view quoters. */
  {
    type: "function",
    name: "maxCollateralForExactOutputView",
    stateMutability: "view",
    inputs: [
      { name: "lending", type: "address" },
      { name: "cToken", type: "address" },
      { name: "cbAmount", type: "uint256" },
    ],
    outputs: [{ type: "uint256" }],
  },
  /**
   * **"Can a position be opened against this collateral AT ALL right now?"**
   * Returns nothing for yes; REVERTS with the reason for no.
   *
   * ⚠️ **THE REVERT IS THE ANSWER, which is why this returns no bool.** It runs
   * the two market-wide checks in the gate's own order through the gate's own
   * internals, so the first failure reported here is the first one a borrow would
   * hit. A boolean would collapse five situations that want five different
   * sentences: `MarketUnstable` (a price is moving; it clears on its own),
   * `LiquidityUnstable` (the $CB pool's DEPTH is moving; nothing the borrower can
   * do), the pool-history errors (a pool cannot serve the 2h read at all — an
   * operator problem, not a market one), `InvalidPool` (the coin is not
   * whitelisted) and `RiskParamsUnset` (nothing is configured).
   *
   * ⚠️ **THIS REPLACES ANY CLIENT-SIDE MIRROR OF THOSE CHECKS.** The screen used
   * to recompute both from `quoteTrailing` and a liquidity floor — a mirror that
   * could only ever agree with the gate by coincidence, and which was wrong twice
   * over. This is the gate. The deviation figures are still read separately, but
   * only to put a NUMBER in the sentence.
   *
   * ⚠️ It deliberately omits the LTV rule. These two checks are ALL-OR-NOTHING —
   * they refuse one wei as readily as a million — which is what makes "can I open
   * at all" a question with no amount in it. Passing is necessary and NOT
   * sufficient; the inventory limits are outside it too.
   *
   * `view`, and it quotes nothing: both checks read only pool accumulators, so
   * this is a plain `eth_call` that batches, never a simulate.
   */
  {
    type: "function",
    name: "checkRisksView",
    stateMutability: "view",
    inputs: [
      { name: "lending", type: "address" },
      { name: "cToken", type: "address" },
    ],
    outputs: [],
  },
  /**
   * The four trailing prices for one pool, in one read: spot and the NESTED
   * 5m / 30m / 2h averages, each for `tokenAmount` of the pool's own token
   * denominated in ETH.
   *
   * ⚠️ **THE SIGNATURE CHANGED AND THE OLD ONE CANNOT BE ENCODED.** It was
   * `(pool, baseAmount, baseToken, quoteToken)`; it is `(ref, tokenAmount)`. The
   * pair is implied by the pool now — every reading is TOKEN → ETH, WETH on V3
   * and native on V4 — so there is no direction left to get backwards, which was
   * the one genuine hazard of the old shape.
   *
   * This is what the site actually wants everywhere: `spot` for display, the
   * MINIMUM for anything held, the MAXIMUM for anything owed, and the three
   * adjacent gaps for the stability check.
   *
   * One call rather than `minTrailingQuote` + `maxTrailingQuote`, and not only to
   * halve the round trips — those two are separate `observe` calls at possibly
   * different blocks, so a min and a max taken apart can straddle a trade and
   * produce a ratio neither block would have agreed to. Taken together they are
   * one snapshot.
   *
   * ⚠️ ALL-OR-NOTHING. Reverts unless the pool's buffer reaches two hours past
   * its anchor, taking the 5m and 30m numbers and the spot price with it. There
   * is no shorter-window fallback and the site must not invent one — a pool that
   * cannot serve this is a pool the contract will not lend against. On V3 that
   * arrives as the string `OLD`; on V4 as `TargetPredatesPool`, which is what
   * this deployment's CB pool answers today.
   */
  {
    type: "function",
    name: "quoteTrailing",
    stateMutability: "view",
    inputs: [
      { ...poolRef, name: "ref" },
      { name: "tokenAmount", type: "uint256" },
    ],
    outputs: [
      {
        type: "tuple",
        components: [
          { name: "spot", type: "uint256" },
          { name: "twap5m", type: "uint256" },
          { name: "twap30m", type: "uint256" },
          { name: "twap2h", type: "uint256" },
        ],
      },
    ],
  },
  /**
   * How long ago the pool last recorded a price.
   *
   * Not a health check — the windows are anchored at this observation, so
   * staleness no longer invalidates an average the way the old `DegradedOracle`
   * rule made it. But it is the number that EXPLAINS a `TargetPredatesPool`: the
   * 2h window starts here and reaches two hours further back, so a pool last
   * traded five hours ago needs seven hours of history. Read for display, and to
   * say why a quiet pool cannot be priced yet.
   */
  {
    type: "function",
    name: "lastObservationAge",
    stateMutability: "view",
    inputs: [{ ...poolRef, name: "ref" }],
    outputs: [{ type: "uint32" }],
  },
  /**
   * One exact-output quote hop between a token and ETH on one pool — **the only
   * quote the site needs that no `(lending, cToken, …)` reading provides.**
   *
   * ⚠️ **THIS IS WHAT REPLACED THE RAW QUOTER CALL, and the replacement is the
   * point.** Sizing `openLeveragedPosition`'s `maxDebtCB` needs "spend how much
   * CB to receive EXACTLY `(L-1)` seeds of collateral", which none of the
   * valuation readings answer: they all sell collateral or spend a known amount
   * of CB. The site used to build a Uniswap V3 path by hand and ask a QuoterV2
   * directly — a path that cannot exist on V4, and this deployment's CB pool is
   * V4. This is the contract's own hop, dispatching on the AMM, and it is exactly
   * what `_buyCollateral` calls to plan the same swap.
   *
   * Two calls make the ceiling, in the contract's own order: first the WETH the
   * collateral costs (`collateral` pool, `tokenToWeth: false`), then the CB that
   * much WETH costs (`CB` pool, `tokenToWeth: true`).
   *
   * ⚠️ `tokenToWeth` is the direction of the SWAP, not of the quote, and it is
   * the argument to get wrong: the V3 path is built reversed for exact-output and
   * the V4 `zeroForOne` is negated, so a flipped flag quotes the opposite trade
   * and returns a plausible number.
   *
   * ⚠️ `v3Fee` is the collateral config's `poolFee` verbatim — 0 on V4, where the
   * contract ignores it. Do not substitute `poolFeeOf` here; that helper is for
   * arithmetic on this side.
   *
   * ⚠️ **SIZE THE CEILING FROM THIS, NEVER FROM THE ORACLE PLUS THE FEES.**
   * Measured on the previous deployment, a fee-only estimate landed ~6.5
   * percentage points short of what the quoter charged, because price impact on a
   * shallow memecoin pool is several times the fees. Every levered open sized
   * that way reverts.
   *
   * Non-`view` because a V3 hop may reach the CALL quoter; still an `eth_call`.
   * The caller supplies `RiskParams` — read `riskParams()` and pass it through.
   */
  {
    type: "function",
    name: "hopExactOutput",
    stateMutability: "nonpayable",
    inputs: [
      { type: "tuple", name: "p", components: riskParamsComponents },
      { ...poolRef, name: "ref" },
      { name: "v3Fee", type: "uint24" },
      { name: "token", type: "address" },
      { name: "tokenToWeth", type: "bool" },
      { name: "amountOut", type: "uint256" },
    ],
    outputs: [{ name: "amountIn", type: "uint256" }],
  },
  /** 8000. The oracle owns this constant; the lending contract forwards to it. */
  { type: "function", name: "MAX_LTV_BPS", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },

  /* Same two lists the lending ABI carries. A revert raised inside the oracle
     reaches a caller identically whether the call went to the oracle directly or
     through the gate, so both ABIs need to decode the same selectors. */
  ...riskErrors,
  ...poolErrors,
] as const;

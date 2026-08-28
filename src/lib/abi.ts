/**
 * The slice of CBLending this screen actually uses, plus the ERC-20 calls that
 * go with it.
 *
 * Hand-written rather than the 106-entry artifact from the protocol repo, for
 * two reasons. `as const` is what lets viem infer argument and return types from
 * the ABI itself, so a typo in an argument list is a compile error rather than a
 * revert someone finds on mainnet. And a static export ships whatever it
 * imports — there is no reason to send the admin surface, the UUPS plumbing and
 * every AccessControl event to a visitor who is here to borrow.
 *
 * Every `error` below is carried deliberately: viem can only turn a revert into
 * a sentence if the error is in the ABI it was given. Drop one and that failure
 * silently degrades to "execution reverted". `describeError` in protocol.ts is
 * the other half of this.
 */

export const lendingAbi = [
  // --- reads -------------------------------------------------------------
  {
    type: "function",
    name: "collateralTokens",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address[]" }],
  },
  {
    type: "function",
    name: "collateralConfigs",
    stateMutability: "view",
    inputs: [{ name: "cToken", type: "address" }],
    outputs: [
      { name: "pool", type: "address" },
      { name: "poolFee", type: "uint24" },
      { name: "enabled", type: "bool" },
      { name: "minCollateralAmount", type: "uint128" },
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
   * **The most $CB this much collateral converts to — the FULL 100% value, and
   * the one valuation the gate itself divides against.**
   *
   * ⚠️ **THIS IS WHAT REPLACED `conservativeLtvBps`, AND IT IS NOT A RENAME OF
   * IT.** That function returned a RATIO for a hypothetical position; this
   * returns a VALUE and leaves the ratio to the caller. The substitution matters
   * because the shape of the rule changed underneath it: the gate is now
   * literally `debtCB > maxCB(cToken, collateral) * MAX_LTV_BPS / BPS` and
   * nothing else, so a borrow ceiling is arithmetic on this number rather than a
   * separate question that had to be asked of a lens.
   *
   * It is the MINIMUM of two independent valuations, and that is the whole
   * design: `windowMaxCB`, the recorded-history leg no single transaction can
   * move but a patient attacker can, and `maxCBForExactInput`, the leg that
   * walks the live curve and pays both pool fees and the price impact of the
   * size — which a patient attacker cannot fake but a single transaction can
   * move. Neither is sufficient alone.
   *
   * ⚠️ **NEITHER LEG IS HAIRCUT ANY MORE.** `liquidationCoverageBps` is gone:
   * as a divisor on a leg of the VALUE it compounded with `MAX_LTV_BPS` instead
   * of standing beside it, so 11500 silently demanded a sale raise 143.75% of
   * the debt rather than the 115% it read as. This is the honest 100% figure.
   *
   * ⚠️ **IT IS NOT A BORROWABLE AMOUNT.** It is the debt that would sit at
   * exactly 100% LTV, and the gate refuses anything over 80% — so passing this
   * figure to a borrow is ALWAYS rejected. It is 125% of the most that could ever
   * be lent against the same collateral.
   *
   * ⚠️ NON-`view`, because the executable leg quotes through QuoterV2, which
   * quotes by executing the swap and reverting with the answer. Still perfectly
   * `eth_call`-able — every call to it from this site is a simulate, never a
   * write. `maxCBView` below is the `view` twin.
   *
   * Reverts rather than guessing when a pool cannot answer: `OLD` without two
   * hours of anchored history, `UninitializedPool` for a pool that was never
   * initialised, `InvalidPool` for a token that was never configured.
   */
  {
    type: "function",
    name: "maxCB",
    stateMutability: "nonpayable",
    inputs: [
      { name: "cToken", type: "address" },
      { name: "collateralAmount", type: "uint256" },
    ],
    outputs: [{ type: "uint256" }],
  },
  /**
   * `maxCB`, reached with a STATICCALL — so it is `view`, and so it batches.
   *
   * Same two legs, same minimum, same number. The only difference is that the
   * executable leg goes through `riskParams().viewQuoter` instead of
   * `riskParams().quoter`, and those are genuinely two different contracts: the
   * canonical Uniswap QuoterV2 quotes by really swapping and unwinding, which
   * writes state, so a static frame refuses it. Only a `ViewQuoter` survives one.
   *
   * ⚠️ **IT INHERITS ONE CONDITION `maxCB` DOES NOT: `viewQuoter` MUST BE SET.**
   * It is optional and validated nowhere. Unset, this reverts `RiskParamsUnset`
   * while `maxCB` carries on answering — so anything that must not fail reads
   * the non-view one. It IS set on this deployment, and the two were checked
   * against each other at the head block: both answer 5604.18 $CB for one
   * CASHCAT, to the wei.
   *
   * Preferred for the poll and the ruler because it is `view`, which means viem
   * folds it into the multicall batch with everything else on the refresh.
   */
  {
    type: "function",
    name: "maxCBView",
    stateMutability: "view",
    inputs: [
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
   * property the ruler needs: `quoteAtTick` is a `mulDiv`, so one reading scales
   * locally to any amount and the ruler moves without an RPC call per pixel. The
   * executable leg has no such property — it is concave and falls with size —
   * which is exactly why the Max button asks `maxCB` for the real figure instead
   * of scaling this one.
   *
   * `windowMaxCB >= maxCB` ALWAYS, with equality when the executable leg is
   * switched off or simply is not the binding one. Today it IS the binding one
   * on CASHCAT, which is the ordinary case for a shallow pool at small sizes.
   */
  {
    type: "function",
    name: "windowMaxCB",
    stateMutability: "view",
    inputs: [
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
   * arithmetic inverse — and this asks the quoter the question backwards
   * instead.
   *
   * ⚠️ **"max" MATCHES ITS SIBLINGS RATHER THAN DESCRIBING THE NUMBER. It is a
   * COST, not a bound**: exactly what the route would charge, not an amount that
   * may be spent up to.
   *
   * ⚠️ It reads the same path bytes as `maxCollateralForExactInput` and means the
   * opposite trade — `quoteExactOutput` decodes a Uniswap path from the output
   * end. Fees push this answer UP and that one DOWN, so the two straddle the
   * naive price by roughly a fee each way (~400bps on two 1% pools) and
   * substituting one for the other understates a collateral requirement by that
   * much.
   *
   * Non-`view`, like everything that reaches the quoter.
   */
  {
    type: "function",
    name: "maxCollateralForExactOutput",
    stateMutability: "nonpayable",
    inputs: [
      { name: "cToken", type: "address" },
      { name: "cbAmount", type: "uint256" },
    ],
    outputs: [{ type: "uint256" }],
  },
  /** `maxCollateralForExactOutput` as a STATICCALL, so it batches. Same caveat as
      `maxCBView`: it needs `riskParams().viewQuoter`, which is set here. */
  {
    type: "function",
    name: "maxCollateralForExactOutputView",
    stateMutability: "view",
    inputs: [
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
   * hit. A boolean would collapse four situations that want four different
   * sentences: `MarketUnstable` (a price is moving; it clears on its own),
   * `LiquidityUnstable` (the $CB pool's DEPTH is moving; nothing the borrower can
   * do), `OLD`/`UninitializedPool` (a pool cannot serve the 2h read at all — an
   * operator problem, not a market one) and `RiskParamsUnset` (nothing is
   * configured).
   *
   * ⚠️ **THIS REPLACES THIS SITE'S CLIENT-SIDE MIRROR OF CHECKS 2 AND 3.** The
   * screen used to recompute both from `quoteTrailing` and a liquidity floor and
   * compare against the params itself — a mirror that could only ever agree with
   * the gate by coincidence. This is the gate. The deviation figures are still
   * read separately, but only to put a NUMBER in the sentence; whether to block
   * is decided here.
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
    inputs: [{ name: "cToken", type: "address" }],
    outputs: [],
  },
  /**
   * The tunable limits and the switches, in one read.
   *
   * ⚠️ **THE STRUCT WAS RESHAPED AND `riskParamsSet()` WAS DELETED WITH IT.**
   * Four things changed at once and every one of them is a silent failure if a
   * client keeps the old shape:
   *   - `isConfigured` moved INTO the struct as its first field. It is forced
   *     true by the setter whatever the caller passed, so it cannot be faked.
   *   - `liquidationCoverageBps` is GONE. `maxCB` is the unhaircut quote now.
   *   - `globalDebtEnabled` / `maxTotalDebtCB` are GONE. There is no
   *     protocol-wide debt ceiling any more, and no `GlobalDebtCapExceeded`.
   *   - `minHistoricalLiquidity`, a FLOOR, became
   *     `historicalLiquidityDeviationBps`, a STABILITY tolerance — a different
   *     question, not a rescaling. See the note on `LiquidityUnstable`.
   * plus `viewQuoter`, which is new and is what makes every `…View` twin work.
   *
   * ⚠️ **IT REVERTS `RiskParamsUnset` ON AN UNCONFIGURED DEPLOYMENT rather than
   * returning a struct of zeros**, and that is why `riskParamsSet()` could be
   * deleted rather than replaced. The zero struct is not safe to hand out: every
   * switch reads `false`, so a caller that branched on it would conclude "the
   * manager turned every optional check off" when the truth is "this deployment
   * does not work yet" — and those two want opposite responses. A `view` that
   * reverts is ordinary; `eth_call` carries the revert data back and viem decodes
   * the custom error exactly as it would from a write.
   */
  {
    type: "function",
    name: "riskParams",
    stateMutability: "view",
    inputs: [],
    outputs: [
      {
        type: "tuple",
        components: [
          { name: "isConfigured", type: "bool" },
          { name: "quoter", type: "address" },
          { name: "viewQuoter", type: "address" },
          { name: "marketStabilityEnabled", type: "bool" },
          { name: "maxDeviationBps", type: "uint16" },
          { name: "liquidationCoverageEnabled", type: "bool" },
          { name: "historicalLiquidityEnabled", type: "bool" },
          { name: "historicalLiquidityDeviationBps", type: "uint16" },
        ],
      },
    ],
  },
  /**
   * Total outstanding CB debt across every open position — the ledger check 4
   * gates on, and the only way to know how much room is left under the global
   * cap.
   *
   * A ledger, not a derived figure, and it must not be reconstructed from
   * balances: a donation raises the CB balance without touching debt, and a
   * bad-debt liquidation retires a loan that was never repaid.
   */
  {
    type: "function",
    name: "totalDebtCB",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  /* The route the mirrors have to be pointed at. `cbPool` is what `CBOracle`
     prices the CB leg against, and reading it off the lending contract rather
     than off the manifest is what keeps the price the screen shows and the price
     the contract enforces on the same pool. */
  { type: "function", name: "WETH", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "cbPool", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "cbPoolFee", stateMutability: "view", inputs: [], outputs: [{ type: "uint24" }] },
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
   * ⚠️ **THERE IS ONLY ONE RATIO NOW, AND THAT IS A REAL CHANGE RATHER THAN A
   * TIDY-UP.** There used to be a second, mirrored reading — `liquidationLtv`,
   * priced in the borrower's favour — and the keeper's trigger compared against
   * THAT while this one gated borrowing. Both it and `isLiquidatable` are gone
   * from the implementation. `closeUsingCollateral` now tests a liquidator with
   * `_ltvRatio`, the same division this reports, so a keeper that reads 9000
   * gets a close that accepts 9000.
   *
   * What that fixes here is a gap this repo had written down and left open: every
   * risk figure on the Positions screen — the colour, the risk word, the "a 25%
   * fall liquidates you" sentence and the 90 mark on every ruler — was computed
   * from this ratio while liquidation was actually decided by the other one. The
   * direction was safe (this is the higher of the two, so the screen said
   * liquidation was nearer than it was) but it was not accurate. It is now, and
   * `health.ts` keeping ONE risk scale turns out to have been the right bet.
   *
   * Rounds UP, so a position sitting exactly on a boundary reads as over rather
   * than under. 0 for a position that does not exist and for one with no debt;
   * `type(uint256).max` when the collateral prices to nothing.
   *
   * ⚠️ NON-`view`, because `maxCB`'s executable leg goes through QuoterV2. Read
   * with a simulate, or use `ltvView`.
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
   * therefore the same number. This is what the position list actually reads:
   * a plain `eth_call` per position that viem folds into the multicall batch,
   * rather than a simulate each.
   *
   * Inherits the one condition every `…View` twin has: `riskParams().viewQuoter`
   * must be set and must be a `ViewQuoter`. It is, on this deployment.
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
   * borrowed CB leaves as collateral, which the contract's own note calls "the
   * entire point". A screen that shows a "$CB handed back" line is describing the
   * loop this replaced.
   *
   * ⚠️ **THE BUY BECAME EXACT-OUTPUT, AND THAT MOVES WHERE THE SWAP'S COST
   * LANDS.** It used to borrow a fixed amount, spend all of it and book whatever
   * arrived — so the cost came out of the COLLATERAL and a requested 4.5x
   * actually opened at 4.430x. Now the collateral is NAMED: seed 10 at 4.5x and
   * the position holds EXACTLY 45, with the cost falling on the debt instead.
   *
   * So the resting ratio is `(L-1) / (L(1-c))`, not `(L-1)/L`, where `c` is the
   * swap's cost — slightly WORSE, by ~0.5pp at a 3% cost, because the cost now
   * inflates the numerator rather than deflating the denominator. `projectLeverage`
   * in `loop.ts` is that arithmetic and nothing in this repo may go back to
   * `(L-1)/L`, which is the shape of the old function.
   *
   * ⚠️ **THE SELECTOR DID NOT CHANGE — `f8f6e558`, four arguments — BUT THE
   * FOURTH ARGUMENT REVERSED MEANING.** It was `minCollateralOut`, a MINIMUM of
   * collateral to receive; it is now `maxDebtCB`, a MAXIMUM of CB to spend. Both
   * are `uint256`, so nothing in the ABI, the selector or the type system catches
   * a caller that kept the old one — and the two are denominated in different
   * tokens, three orders of magnitude apart on this pair. A stale caller reverts
   * `Too much requested`, which is merely the safe direction and not a warning.
   * This is the second time this function's fourth argument has changed meaning
   * without changing shape; check the argument, not just the selector.
   *
   * ⚠️ **SLIPPAGE IS THE CALLER'S** — `maxSlippageBps` is gone from the contract
   * and is not coming back. The contract's reasoning: no constant large enough to
   * clear the round-trip fee (~200bps, both hops are the 1% tier here) leaves the
   * top of the range reachable, and the right number depends on the fee tiers of
   * whatever is whitelisted. It is safe to hand over because the cap only bounds
   * what the BORROWER is willing to owe — the post-state checks protect the
   * protocol whatever the fill, so the worst a careless ceiling buys is a revert.
   *
   * ⚠️ `MAX_LEVERAGE_BPS` is 45_000 but that is a CAP, not a promise: measured
   * against these pools 4x already reverts `LtvTooHigh`. The reachable ceiling
   * moves with the fee tiers of whatever is whitelisted, which is why the sheet
   * warns from the projection rather than trusting the bound.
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
   * Read rather than written down, like the leverage bounds, because it is a
   * number the screen sizes a Max button from and a constant here would be a
   * number that can silently stop being true.
   *
   * Three properties the UI has to respect, all from the contract's own note.
   * It is measured on the **total**, not on the borrow — topping up a loan is
   * checked as `existing debt + this borrow`, so the room on an open position is
   * the cap minus what it already owes. It is measured against the balance
   * **before** the $CB leaves, which is what makes it self-tightening: every
   * loan shrinks the inventory the next one is measured against. And it binds
   * **only at borrow time** — a position whose debt later exceeds 20% of a
   * drained inventory is untouched and every exit stays open, so nothing here
   * belongs anywhere near repay, add, withdraw or close.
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
   * exposure owes $CB they have never held, and until this existed their only
   * ways out were to buy the debt on the market or let a liquidator take the
   * collateral *and* the ~10% above the debt. This sells only as much collateral
   * as the debt costs — an exact-*output* swap, so the router spends what the
   * trade actually costs and no more — and every remaining token comes back.
   *
   * Two properties matter to the screen calling it.
   *
   * It **reads no oracle**. Debt and collateral come from storage and the price
   * bound comes from the caller, which makes it a third oracle-free exit beside
   * `repay` and `addCollateral`. When a pool goes quiet and `quoteCBInWeth`
   * starts reverting `DegradedOracle` — an hour of no trades is enough, and it
   * has happened on this deployment — `withdrawCollateral` and `liquidate` fail
   * closed while this still works.
   *
   * And it is **quotable by simulation**. `outputs` is not decoration: an
   * `eth_call` runs the real swap against real pool state and hands back the
   * collateral the owner would keep, then throws the state away. That is the
   * executable price with impact included, which a TWAP cannot tell you and
   * which is the number the visitor is actually deciding on. The same call
   * answers the failure case, reverting `InsufficientCollateralToClose` with the
   * exact $CB top-up needed. `useCloseQuote` in protocol.ts is that call.
   *
   * `minCollateralToReceive` is a floor on what survives, not a Uniswap-shaped
   * cap on what is spent — the contract does the subtraction. Zero is legal and
   * is what the quote passes to learn the unconstrained outcome; what the
   * visitor signs is that quote less a tolerance they can see.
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
  // with the following signature: 0x…". The Solidity source carries the same
  // comments for the same reason; these are the matching half on this side.
  //
  // ⚠️ THEY WERE GENERATED FROM THIS ABI, NOT TYPED. Every hand-computed
  // selector in this session was wrong at least once, and a wrong one is worse
  // than none: it reads as a fact and sends whoever trusts it looking in the
  // wrong place. Regenerate rather than edit, with `toFunctionSelector` over the
  // `error` entries below — the signature is `Name(type,type)`, argument NAMES
  // excluded.
  //
  // A selector here is only a claim about THIS file. Whether the contract can
  // actually raise it is a separate question, answered by looking for the
  // selector in the deployed implementation's bytecode.
  { type: "error", name: "ZeroAddress", inputs: [] }, // 0xd92e233d
  { type: "error", name: "ZeroAmount", inputs: [] }, // 0x1f2a2005
  { type: "error", name: "InvalidAmount", inputs: [] }, // 0x2c5211c6
  { type: "error", name: "InvalidPool", inputs: [] }, // 0x2083cd40
  { type: "error", name: "InvalidToken", inputs: [] }, // 0xc1ab6dc1
  { type: "error", name: "CollateralDisabled", inputs: [] }, // 0x02e2d6e6
  { type: "error", name: "NoPosition", inputs: [] }, // 0xabf0f034
  { type: "error", name: "NotPositionOwner", inputs: [] }, // 0x70d645e3
  { type: "error", name: "DustAmount", inputs: [] }, // 0x1d25e4d7
  { type: "error", name: "LtvTooHigh", inputs: [{ name: "ltvBps", type: "uint256" }] }, // 0x3f5142a5
  /* Raised by `openLeveragedPosition` for a multiple outside 10_001…45_000.
     Live again on this implementation. Kept decodable rather than guarded
     against in the UI: the slider is drawn from the contract's own bounds, so
     reaching this means those bounds moved under us, and the right answer to
     that is the contract's sentence and not a stale clamp. */
  { type: "error", name: "LeverageOutOfBounds", inputs: [{ name: "bps", type: "uint256" }] }, // 0x624598a7
  /* ⚠️ RAISED BY `closeUsingCollateral`, WHICH THIS SITE CALLS — but only on the
     LIQUIDATOR's branch, and only from 2026-08-28, when a trigger deleted the day
     before was restored. `liquidate` no longer exists as its own function: the
     owner's exit and the forced close are one selector now, separated by who
     calls. An owner is ungated and reads no price, which is the property that
     keeps an unreadable pool from ever trapping a borrower; a keeper is refused
     below `LIQ_THRESHOLD_BPS`. So a visitor closing their own loan can never see
     this, and it is carried anyway because the two paths share a selector and a
     bare "0x4fd4b9f7" would be the alternative if that ever stops being true. */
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
   *
   * Checked after `InsufficientCBLiquidity` in the contract, deliberately: a
   * request bigger than the whole inventory also breaks 20% of it, and "the desk
   * is dry" is the more useful of the two answers.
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
   * The number is measured, not estimated. There is no oracle in that function
   * to estimate from, and a TWAP figure would be the wrong one anyway — so the
   * failure path really sells the collateral, reads what it fetched, and then
   * reverts, which discards the sale along with everything else. What arrives
   * here is therefore exact for that block, price impact included, and is
   * directly actionable: top up by this much and `repay` closes the position.
   */
  { type: "error", name: "InsufficientCollateralToClose", inputs: [{ name: "cbShortfall", type: "uint256" }] }, // 0x8dabc83b
  { type: "error", name: "EnforcedPause", inputs: [] }, // 0xd93c0665

  // --- the five risk checks, refused ---------------------------------------
  //
  // These replace the whole `TwapOracle` error family outright. `StaleOracle`,
  // `DegradedOracle`, `ZeroWindow`, `WindowOutOfBounds` and `SlippageOutOfBounds`
  // are gone from the implementation and were REMOVED here rather than left
  // behind: an error decoder for a revert that can no longer happen is not
  // harmless, it is a sentence the site is prepared to tell somebody about a
  // mechanism the contract does not have. The window is fixed at 2h and anchored
  // at the pool's last observation now, so there is no window to be out of
  // bounds and no staleness to be degraded by.
  //
  // What can still fail a price read is the pool's buffer not SPANNING two
  // hours, and that arrives as `OLD` — a bare string revert raised by Uniswap's
  // own `observe`, not a custom error. viem surfaces it as `reason`, so there is
  // nothing to declare here; `describeError` matches on the string.

  /** Check 2. Deliberately bare — which of the six window comparisons tripped is
      not something a visitor can do anything different about, and the honest
      answer is "come back in a minute" rather than a number. */
  { type: "error", name: "MarketUnstable", inputs: [] }, // 0xc2eaeb11
  /**
   * The CB/WETH pool's DEPTH is moving abnormally — one of live / 5m / 30m / 2h
   * disagrees with the next by more than `historicalLiquidityDeviationBps`.
   *
   * ⚠️ **THIS REPLACED `InsufficientHistoricalLiquidity(uint256,uint256)`, AND
   * THE QUESTION CHANGED WITH IT.** That was a FLOOR — "is this pool deep
   * enough?" — and it could never see the thing it was aimed at. The harmonic
   * mean the accumulator produces is violently asymmetric: over a 5-minute
   * window a one-second spike UP from 1e20 to 1e30 moves the reading by 0.3%,
   * invisible under any tolerance, while a one-second DIP moves it by a factor
   * of thirty million. So the means ignore spikes and are dominated by dips, and
   * a floor only ever stopped just-in-time liquidity INDIRECTLY, by demanding
   * the pool be deep in the first place.
   *
   * This asks whether the depth is STABLE instead, comparing adjacent windows
   * exactly as the price check does — and the LIVE leg is what makes it work,
   * since a spike younger than five minutes barely registers in any of the
   * three means.
   *
   * ⚠️ It refuses in BOTH directions and both are wanted: a rise is depth that
   * just arrived (which flatters `maxCB`'s executable leg for exactly as long as
   * the borrow takes), a fall is depth that just left. And a genuinely constant
   * pool now passes at any tolerance however thin it is — the check has no
   * opinion on absolute depth any more, because `maxCB`'s executable leg already
   * prices thinness position by position, in the size that actually matters.
   *
   * Bare, like `MarketUnstable`, and for the same reason: it is a market
   * condition, not a quantity the caller can act on.
   */
  { type: "error", name: "LiquidityUnstable", inputs: [] }, // 0x07c77b8c
  /* ⚠️ THREE ERRORS WERE DELETED HERE RATHER THAN LEFT BEHIND, and the deletion
     is the point. `InsufficientLiquidationCoverage` and `GlobalDebtCapExceeded`
     name checks this contract does not have — the executable coverage test is a
     LEG of `maxCB` now and surfaces as `LtvTooHigh`, and the protocol-wide debt
     ceiling is gone outright along with `maxTotalDebtCB`. `InsufficientHistorical-
     Liquidity` is the floor described above. A decoder for a revert that can no
     longer happen is worse than a missing one: it is a sentence the site is ready
     to tell somebody about a mechanism that is not there, and it would be told
     confidently. Same call this repo made when `StaleOracle` and `DegradedOracle`
     went with the oracle that raised them. */
  /**
   * Nothing is configured: `setRiskParams` has never run.
   *
   * The fail-closed state of a fresh deployment, and it was the LIVE state for
   * the whole time this site pointed at the previous proxy — so this is not a
   * theoretical entry. Every risk-increasing call reverts with it.
   *
   * ⚠️ **IT ALSO COMES OUT OF `riskParams()` ITSELF NOW, WHICH IS HOW THE SCREEN
   * KNOWS.** `riskParamsSet()` was deleted; the getter reverts with this instead
   * of returning a struct of zeros, so `loadMarket` catches it and sets
   * `configured` false. That is why the entry has to be here even though no
   * write path on this site would otherwise decode it: without it the market poll
   * cannot tell "not configured yet" from "the read failed", and the screen would
   * say nothing before the button rather than after the wallet.
   *
   * The other two `…View` readings raise it too, for a different reason: they go
   * through `viewQuoter`, which is optional, so an unset one reverts here while
   * the gate carries on working.
   */
  { type: "error", name: "RiskParamsUnset", inputs: [] }, // 0xc6d62081
  { type: "error", name: "InvalidRiskParams", inputs: [] }, // 0x09ef3c1f
  /** Raised by `UniswapOracle` for a pool that was never initialised. The one
      survivor of the old oracle's error list, and it survives because the
      library still raises it. */
  { type: "error", name: "UninitializedPool", inputs: [] }, // 0x33340886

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


/**
 * `CBOracle` — the only readable surface onto `UniswapOracle`.
 *
 * That library is `internal`, so it inlines into whatever calls it and compiles
 * to an 86-byte placeholder: there is no address to send an `eth_call` to.
 * CBLending holds the only production copy and exposes just ratios for existing
 * position ids. `quoteCollateralInWeth` and `quoteCBInWeth`, which this site
 * used to price both fields from, are gone. So a unit price for the ruler, the
 * Max button and the WETH sub-lines has to come from here.
 *
 * ⚠️ **IT IS A MIRROR, NOT THE SOURCE OF TRUTH.** CBLending does not read from
 * this contract and never will — it carries its own inlined copy of the same
 * library, so the two agree only while both were compiled from one commit.
 * Redeploy it with any change to `UniswapOracle`, or take it out of service. A
 * health figure that disagrees with the gate is a debugging tool that lies.
 *
 * Only the TRAILING reads are declared. There are two sets in the library and
 * they are not interchangeable: `quoteWithHistory` returns five DISJOINT buckets
 * (0-5m, 5-15m, 15-30m, 30-60m) and has no consumer inside the protocol at all,
 * while `quoteTrailing` returns the four NESTED windows — spot / 5m / 30m / 2h —
 * that checks 1 and 2 are specified against. Declaring both invites reading the
 * wrong pair, which is exactly how a mirror ends up disagreeing with the gate it
 * exists to explain, so the disjoint set is deliberately absent.
 */
export const oracleAbi = [
  /**
   * The four trailing prices in one read, which is what this site actually wants
   * everywhere: `spot` for display, the MINIMUM for anything held, the MAXIMUM
   * for anything owed, and the three adjacent gaps for check 2.
   *
   * One call rather than `minTrailingQuote` + `maxTrailingQuote`, and not only to
   * halve the round trips — those two are separate `observe` calls at possibly
   * different blocks, so a min and a max taken apart can straddle a trade and
   * produce a ratio neither block would have agreed to. Taken together they are
   * one snapshot.
   *
   * ⚠️ ALL-OR-NOTHING. Reverts `OLD` unless the pool's buffer reaches two hours
   * past its anchor, taking the 5m and 30m numbers and the spot price with it.
   * There is no shorter-window fallback and the site must not invent one — a
   * pool that cannot serve this is a pool the contract will not lend against.
   */
  {
    type: "function",
    name: "quoteTrailing",
    stateMutability: "view",
    inputs: [
      { name: "pool", type: "address" },
      { name: "baseAmount", type: "uint256" },
      { name: "baseToken", type: "address" },
      { name: "quoteToken", type: "address" },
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
  /* ⚠️ `minTrailingLiquidity` WAS HERE AND IS DELETED, not merely unused. Its
     whole doc explained it as "the number check 3 compares against its floor" —
     and there is no floor: `minHistoricalLiquidity` became
     `historicalLiquidityDeviationBps`, a stability tolerance over live↔5m↔30m↔2h.
     A reading whose explanation describes a mechanism the contract does not have
     is the thing this repo keeps deleting rather than leaving behind, and this
     one had the extra hazard of still ANSWERING: it is on CBOracle, it returns a
     plausible number, and the next person to reach for it would compare it
     against a tolerance and get a blocker that is confidently wrong.
     `checkRisksView` on the lending contract is what answers this now, and it is
     the gate rather than a mirror of it. */
  /** How long ago the pool last recorded a price. Not a health check any more —
      the windows are anchored at this observation, so staleness no longer
      invalidates an average the way the old `DegradedOracle` rule made it. Read
      for display, and to explain a pool nobody is trading. */
  {
    type: "function",
    name: "lastObservationAge",
    stateMutability: "view",
    inputs: [{ name: "pool", type: "address" }],
    outputs: [{ type: "uint32" }],
  },
  { type: "error", name: "UninitializedPool", inputs: [] }, // 0x33340886
] as const;


/**
 * `IQuoterV2`, for the ONE quote the lending contract does not expose.
 *
 * ⚠️ **THIS IS NOT A SHORTCUT PAST `RiskChecks`, AND IT IS NOT USED FOR SIZING
 * ANY LIMIT.** Every gate, every Max and every ratio on this site comes from
 * `maxCB` and its siblings, which are the functions the contract itself divides
 * against. This exists for `openLeveragedPosition`'s `maxDebtCB` argument, and
 * that argument is the BORROWER'S OWN CEILING — the contract's post-state checks
 * protect the protocol whatever the fill, so a number quoted here can only cost
 * the visitor a revert, never the desk a bad loan.
 *
 * The reason it has to be asked directly is a genuine gap rather than an
 * oversight. `RiskChecks` exposes four quoting readings and none of them is the
 * levered buy: `maxCBForExactInput` sells collateral for CB,
 * `maxCollateralForExactInput` spends a KNOWN amount of CB, and
 * `maxCollateralForExactOutput` reads the same path bytes backwards and so also
 * sells. What the levered open needs is "spend how much CB to receive EXACTLY
 * `(L-1)` seeds of collateral", which is `quoteExactOutput` along the sell path —
 * a combination the contract quotes internally, in `_buyExactCollateral`, and
 * never publishes.
 *
 * ⚠️ **THE ADDRESS IS READ FROM `riskParams().viewQuoter`, NEVER WRITTEN DOWN.**
 * There are two quoters on this deployment and they are different contracts:
 * `quoter` is the gate's, reached by CALL, and the canonical Uniswap QuoterV2
 * works there because it quotes by really swapping and unwinding. `viewQuoter`
 * must survive a STATICCALL, so it is the repo's own `ViewQuoter`. Only the
 * second can be read with a plain `eth_call`, which is what this does.
 *
 * ⚠️ **THE PATH IS REVERSED FOR EXACT-OUTPUT and this is the trap the contract
 * warns about twice.** `quoteExactOutput` decodes a Uniswap path from the OUTPUT
 * end, so buying collateral with CB is written `cToken | collFee | WETH | cbFee |
 * CB` — output first, input last — which is byte-identical to the path
 * `closeUsingCollateral` hands `exactInput` to do the exact opposite. Only which
 * function receives it says what it means. `swap.ts` builds it in one place for
 * that reason.
 */
export const quoterAbi = [
  {
    type: "function",
    name: "quoteExactOutput",
    stateMutability: "view",
    inputs: [
      { name: "path", type: "bytes" },
      { name: "amountOut", type: "uint256" },
    ],
    outputs: [
      { name: "amountIn", type: "uint256" },
      { name: "sqrtPriceX96AfterList", type: "uint160[]" },
      { name: "initializedTicksCrossedList", type: "uint32[]" },
      { name: "gasEstimate", type: "uint256" },
    ],
  },
] as const;

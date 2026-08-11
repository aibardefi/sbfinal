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
  {
    type: "function",
    name: "quoteCollateralInWeth",
    stateMutability: "view",
    inputs: [
      { name: "cToken", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "quoteCBInWeth",
    stateMutability: "view",
    inputs: [{ name: "amount", type: "uint256" }],
    outputs: [{ type: "uint256" }],
  },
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
  {
    type: "function",
    name: "ltvBps",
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
   * This replaces `openPositionLoop`, which is gone from the deployed
   * implementation — checked, not assumed: `0x17237d84…` carries `cdfcbbf7` and
   * not `eebd7612`. It is not a rename. The loop borrowed and swapped in rounds
   * and came to rest on the LTV cap; this borrows **once**, buys collateral
   * **once**, and lands where the multiple puts it.
   *
   * `leverageBps` is the whole of the request: 20_000 is 2x, 45_000 is the
   * contract's ceiling of 4.5x, and the position ends up holding `L` seeds of
   * collateral against a debt worth `L - 1` of them. So the resting ratio is
   * `(L - 1) / L` — 2x → 50%, 3x → 66.67%, 4x → 75%, 4.5x → 77.78% — and not
   * MAX_LTV, which is what the old loop always converged to.
   *
   * Nothing is handed back. The loop transferred its trailing borrow out and the
   * visitor finished holding some $CB; here every borrowed token is spent buying
   * collateral, which the contract's own note calls "the entire point". A screen
   * that still shows a "$CB handed back" line is describing the old function.
   *
   * Slippage is deliberately not a parameter: `minOut` comes from the same TWAP
   * ticks that sized the borrow, times `BPS - maxSlippageBps`. The debt is fixed
   * before the swap and the collateral received is what varies, so a bad fill is
   * worn by the position — and `_openPosition` then re-reads the oracle and
   * reverts `LtvTooHigh` if the fill was bad enough to break the target, which
   * unwinds the swap and the seed pull with it.
   */
  {
    type: "function",
    name: "openLeveragedPosition",
    stateMutability: "nonpayable",
    inputs: [
      { name: "cToken", type: "address" },
      { name: "collateralAmount", type: "uint256" },
      { name: "leverageBps", type: "uint256" },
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
  /* How far below the TWAP the contract lets its own swaps fill. Not a setting
     this site can pass — it is read because it is the difference between the
     multiple asked for and the worst multiple that can come back, and because
     above 357 it starts putting the top of the leverage range out of reach.
     Live value on this deployment is 1000. */
  {
    type: "function",
    name: "maxSlippageBps",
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
  { type: "error", name: "ZeroAddress", inputs: [] },
  { type: "error", name: "ZeroAmount", inputs: [] },
  { type: "error", name: "InvalidAmount", inputs: [] },
  { type: "error", name: "InvalidPool", inputs: [] },
  { type: "error", name: "InvalidToken", inputs: [] },
  { type: "error", name: "CollateralDisabled", inputs: [] },
  { type: "error", name: "NoPosition", inputs: [] },
  { type: "error", name: "NotPositionOwner", inputs: [] },
  { type: "error", name: "DustAmount", inputs: [] },
  { type: "error", name: "LtvTooHigh", inputs: [{ name: "ltvBps", type: "uint256" }] },
  /* Raised by `openLeveragedPosition` for a multiple outside 10_001…45_000.
     It replaces `TargetLtvOutOfBounds`, which belonged to the loop and cannot
     be reverted by anything on this implementation. Kept decodable rather than
     guarded against in the UI: the slider is drawn from the contract's own
     bounds, so reaching this means those bounds moved under us, and the right
     answer to that is the contract's sentence and not a stale clamp. */
  { type: "error", name: "LeverageOutOfBounds", inputs: [{ name: "bps", type: "uint256" }] },
  { type: "error", name: "NotLiquidatable", inputs: [{ name: "ltvBps", type: "uint256" }] },
  {
    type: "error",
    name: "InsufficientCBLiquidity",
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
    name: "PositionDebtCapExceeded",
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
  { type: "error", name: "InsufficientCollateralToClose", inputs: [{ name: "cbShortfall", type: "uint256" }] },
  { type: "error", name: "WindowOutOfBounds", inputs: [] },
  { type: "error", name: "SlippageOutOfBounds", inputs: [] },
  { type: "error", name: "EnforcedPause", inputs: [] },

  // The four below are thrown by the `TwapOracle` library, not by CBLending
  // itself. That distinction is invisible from outside — the library is
  // internal, so its code is inlined into the implementation and its reverts
  // arrive as if the lending contract raised them — but it is the reason they
  // were missing here: reading the contract's own error list is not enough.
  //
  // They are the reason a price read fails, so leaving them out cost real time:
  // `quoteCBInWeth` reverting with an undecodable `0x533e5228` looks like a
  // broken RPC, and the screen said so. Decoded, it says the pool's newest
  // observation is 3286 seconds old where at most 150 is allowed.
  //
  // `consult` demands both that the pool's history spans the whole TWAP window
  // (`StaleOracle`) and that its newest observation is no older than a quarter
  // of it (`DegradedOracle`), the second because Uniswap extrapolates the gap
  // from the current tick — a stale pool would otherwise report spot dressed up
  // as an average. A pool with an observation cardinality of 1 has one slot, so
  // its oldest and newest observation are the same one, and it can never satisfy
  // both at once at any window.
  {
    type: "error",
    name: "StaleOracle",
    inputs: [
      { name: "oldestAvailable", type: "uint32" },
      { name: "required", type: "uint32" },
    ],
  },
  {
    type: "error",
    name: "DegradedOracle",
    inputs: [
      { name: "newestAge", type: "uint32" },
      { name: "maxAge", type: "uint32" },
    ],
  },
  { type: "error", name: "ZeroWindow", inputs: [] },
  { type: "error", name: "UninitializedPool", inputs: [] },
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

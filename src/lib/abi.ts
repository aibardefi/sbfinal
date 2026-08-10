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
   * The leverage loop, in one transaction, inside the lending contract itself.
   *
   * This is why there is no looper contract in this repo and no thirty-signature
   * sequence behind the levered open. `_openPosition` is reached by a private
   * jump rather than a CALL, so `msg.sender` is still the visitor and the
   * position belongs to them — every ordinary path afterwards (`repay`,
   * `addCollateral`, `withdrawCollateral`, `borrowCB`) works on it, and the
   * site's Positions screen lists it like any other loan.
   *
   * Two properties matter to the screen that calls it. `loops` is a **ceiling**:
   * the run stops early when borrow headroom converges to zero or the desk's $CB
   * runs out, and `PositionLooped` reports how many iterations actually
   * happened. And the trailing borrow is never swapped — it is transferred out
   * exactly as a plain borrow would be, so the visitor ends holding some $CB.
   *
   * Slippage is deliberately not a parameter: each swap's floor comes from the
   * same TWAP ticks that sized the borrow, times `BPS - maxSlippageBps`.
   */
  {
    type: "function",
    name: "openPositionLoop",
    stateMutability: "nonpayable",
    inputs: [
      { name: "cToken", type: "address" },
      { name: "collateralAmount", type: "uint256" },
      { name: "targetLtvBps", type: "uint256" },
      { name: "loops", type: "uint256" },
    ],
    outputs: [{ name: "positionId", type: "uint256" }],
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
   * The exit for a levered loan. Someone who looped one coin into five times the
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
  // Raised by `openPositionLoop` for a target of 0 or one above MAX_LTV_BPS.
  { type: "error", name: "TargetLtvOutOfBounds", inputs: [{ name: "bps", type: "uint256" }] },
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

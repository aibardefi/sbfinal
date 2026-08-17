/**
 * The slice of CBPump this site uses, written out by hand.
 *
 * Hand-written rather than importing `out/CBPump.json`, for two reasons. A JSON
 * import is typed `Abi` and viem's inference collapses to `unknown` on every
 * read, so the amounts stop being `bigint` at the type level — on a site whose
 * every number is a `uint256`, that is the check we least want to lose. And a
 * compiled artifact is 400 lines of internals we never call.
 *
 * The errors matter as much as the functions: `simulateContract` throws the
 * contract's own revert, and it can only be named if it is declared here. An
 * error missing from this list reaches the visitor as a hex selector.
 *
 * Every signature below was read off `src/pump/CBPump.sol` in the protocol repo.
 * Nothing here may be "tidied" to look nicer than the contract — the encoding is
 * the contract's, not ours.
 */

export const pumpAbi = [
  // --- the capital pool -------------------------------------------------
  {
    type: "function",
    name: "deposit",
    stateMutability: "payable",
    inputs: [],
    outputs: [{ name: "shares", type: "uint256" }],
  },
  {
    type: "function",
    name: "withdraw",
    stateMutability: "nonpayable",
    inputs: [{ name: "shares", type: "uint256" }],
    outputs: [{ name: "assets", type: "uint256" }],
  },

  // --- launching and unwinding ------------------------------------------
  {
    type: "function",
    name: "launchAndOpenPosition",
    stateMutability: "payable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "name", type: "string" },
          { name: "symbol", type: "string" },
          { name: "description", type: "string" },
          { name: "imageURI", type: "string" },
          { name: "socials", type: "string" },
        ],
      },
      { name: "leverageBps", type: "uint256" },
    ],
    outputs: [
      { name: "positionId", type: "uint256" },
      { name: "token", type: "address" },
    ],
  },
  {
    type: "function",
    name: "closePosition",
    stateMutability: "nonpayable",
    inputs: [{ name: "positionId", type: "uint256" }],
    outputs: [],
  },

  // --- reads -------------------------------------------------------------
  {
    type: "function",
    name: "positions",
    stateMutability: "view",
    inputs: [{ name: "positionId", type: "uint256" }],
    outputs: [
      { name: "owner", type: "address" },
      { name: "token", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "debtEth", type: "uint256" },
      { name: "bought", type: "uint256" },
      { name: "fee", type: "uint24" },
      { name: "tickSpacing", type: "int24" },
      { name: "hooks", type: "address" },
    ],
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
    name: "nextPositionId",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "totalSupply",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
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
  {
    type: "function",
    name: "LAUNCH_SUPPLY",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint128" }],
  },
  {
    type: "function",
    name: "LAUNCHER",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },
  {
    type: "function",
    name: "poolManager",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "address" }],
  },

  // --- events ------------------------------------------------------------
  {
    type: "event",
    name: "Launched",
    inputs: [
      { name: "positionId", type: "uint256", indexed: true },
      { name: "creator", type: "address", indexed: true },
      { name: "token", type: "address", indexed: true },
      { name: "ethSpentOnFirstBuy", type: "uint256", indexed: false },
      { name: "firstBuy", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "PositionOpened",
    inputs: [
      { name: "positionId", type: "uint256", indexed: true },
      { name: "owner", type: "address", indexed: true },
      { name: "token", type: "address", indexed: true },
      { name: "deposited", type: "uint256", indexed: false },
      { name: "bought", type: "uint256", indexed: false },
      { name: "debtEth", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "PositionClosed",
    inputs: [
      { name: "positionId", type: "uint256", indexed: true },
      { name: "owner", type: "address", indexed: true },
      { name: "token", type: "address", indexed: true },
      { name: "sold", type: "uint256", indexed: false },
      { name: "proceedsEth", type: "uint256", indexed: false },
      { name: "debtEth", type: "uint256", indexed: false },
      { name: "returnedToOwner", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "BadDebt",
    inputs: [
      { name: "positionId", type: "uint256", indexed: true },
      { name: "owner", type: "address", indexed: true },
      { name: "shortfallEth", type: "uint256", indexed: false },
    ],
  },

  // --- errors ------------------------------------------------------------
  { type: "error", name: "ZeroAmount", inputs: [] },
  { type: "error", name: "ZeroAddress", inputs: [] },
  { type: "error", name: "NoPosition", inputs: [] },
  { type: "error", name: "NotPositionOwner", inputs: [] },
  { type: "error", name: "NativeTransferFailed", inputs: [] },
  { type: "error", name: "LaunchFailed", inputs: [] },
  { type: "error", name: "NotNativePool", inputs: [] },
  { type: "error", name: "NotPoolManager", inputs: [] },
  { type: "error", name: "PoolManagerRequired", inputs: [] },
  { type: "error", name: "ReentrancyGuardReentrantCall", inputs: [] },
  {
    type: "error",
    name: "LeverageOutOfBounds",
    inputs: [{ name: "leverageBps", type: "uint256" }],
  },
  {
    type: "error",
    name: "InsufficientLiquidity",
    inputs: [
      { name: "requested", type: "uint256" },
      { name: "available", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "TransferAmountMismatch",
    inputs: [
      { name: "requested", type: "uint256" },
      { name: "received", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "TokenBudgetExceeded",
    inputs: [
      { name: "required", type: "uint256" },
      { name: "budget", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "ERC20InsufficientBalance",
    inputs: [
      { name: "sender", type: "address" },
      { name: "balance", type: "uint256" },
      { name: "needed", type: "uint256" },
    ],
  },
] as const;

/** The bit of ERC-20 a launched token has to answer for the feed to name it. */
export const erc20Abi = [
  {
    type: "function",
    name: "symbol",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "string" }],
  },
  {
    type: "function",
    name: "name",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "string" }],
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ type: "uint8" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

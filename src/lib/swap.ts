/**
 * What a CB → collateral trip costs, and what it would cost right now.
 *
 * This site does not swap. `links.ts` sends people to app.uniswap.org to trade,
 * and the levered open's buy happens inside `CBLending.openLeveragedPosition` on
 * a path the contract builds itself. What is left here is what that forecast
 * needs and cannot get anywhere else: how much of the buy the pools take, and —
 * since the buy became exact-OUTPUT — what it will actually charge in $CB.
 *
 * **Both hops, because the path is two hops.** There is no CB/collateral pool on
 * this chain — every memecoin here is paired against WETH, which is also why
 * every route the contract builds and every price it reads goes through a
 * token/WETH pool. So CB reaches CASHCAT as CB → WETH → CASHCAT, and both legs
 * are read from the chain: the collateral leg from `collateralConfigs().poolFee`,
 * the CB leg from `cbPoolFee()`. Both answer 10000 today; neither is written down
 * here, because a fee tier typed into a constant is a projection that goes
 * quietly wrong the day a deeper pool is used.
 */

import { encodePacked, type Address } from "viem";
import { DEPLOYMENT, publicClient } from "./chain";
import { lendingAbi, quoterAbi } from "./abi";

const lending = { address: DEPLOYMENT.lending, abi: lendingAbi } as const;

/**
 * How much of a swap the pools keep, in basis points, for one CB → collateral
 * trip. Two hops, so two fees, and they compound rather than add — 199 bps for
 * two 1% pools, not 200.
 *
 * Named for a trip and not a round trip: `openLeveragedPosition` buys once and
 * never sells back, so this is charged once over the whole position.
 *
 * ⚠️ It is a FEE FLOOR, not the cost. Price impact sits on top of it and is not
 * modelled here at all — that is what `quoteLeveredBuy` is for, and why the
 * projection built on this number is a best case rather than an estimate.
 */
export const swapCostBps = (cbFee: number, collFee: number) =>
  10_000 - Math.round(((1 - cbFee / 1_000_000) * (1 - collFee / 1_000_000)) * 10_000);

/** The fee tiers for one CB → collateral trip, both read from the chain. */
export async function swapFees(cToken: Address): Promise<{ cbFee: number; collFee: number }> {
  const [cbFee, config] = await Promise.all([
    /* `cbPoolFee()` off the lending contract rather than `fee()` off the pool.
       They agree — the contract sets it from the pool at `initialize` — but this
       is the copy the contract actually encodes into its swap paths, and the
       point of reading rather than assuming is to read the one that is used. */
    publicClient.readContract({ ...lending, functionName: "cbPoolFee" }),
    publicClient.readContract({ ...lending, functionName: "collateralConfigs", args: [cToken] }),
  ]);
  // collateralConfigs returns (pool, poolFee, enabled, minCollateralAmount).
  return { cbFee: Number(cbFee), collFee: Number(config[1]) };
}

/**
 * The path `openLeveragedPosition` swaps along, in the byte order an
 * EXACT-OUTPUT call wants: `cToken | collFee | WETH | cbFee | CB`.
 *
 * ⚠️ **OUTPUT TOKEN FIRST.** Uniswap decodes an exact-output path from the output
 * end, so buying collateral with CB is written collateral-first even though CB is
 * what gets spent. These exact bytes are what `_buyExactCollateral` hands
 * `router.exactOutput` — and they are also, byte for byte, what
 * `closeUsingCollateral` hands `exactInput` to do the precise opposite. Only
 * which function receives them says which trade it is, which is why this is
 * built in one place and handed to one caller.
 */
const leveredBuyPath = (cToken: Address, collFee: number, cbFee: number) =>
  encodePacked(
    ["address", "uint24", "address", "uint24", "address"],
    [cToken, collFee, DEPLOYMENT.weth, cbFee, DEPLOYMENT.cb]
  );

/**
 * What buying exactly `amountOut` of collateral will cost in $CB, quoted along
 * the route the contract will actually take.
 *
 * ⚠️ **THIS EXISTS BECAUSE THE BUY BECAME EXACT-OUTPUT, and the fourth argument
 * of `openLeveragedPosition` is a $CB ceiling now rather than a collateral
 * floor.** A floor could be derived from the seed alone — `(L-1)` seeds needs no
 * price, because a multiple is denominated in the seed. A ceiling cannot: it is
 * in the other token, so it needs a price, and a price with the size's impact in
 * it rather than a unit rate.
 *
 * Which rules out the obvious substitutes, in the direction that matters. The
 * oracle's `windowMaxCB` values collateral at the MINIMUM of four windows and CB
 * at the maximum — deliberately pessimistic about what collateral is worth,
 * which for a COST is the wrong way round: it would under-state the $CB needed
 * and hand the router a ceiling it cannot meet, so every levered open would
 * revert `Too much requested`. This walks the real curve instead and pays the
 * fees and the impact the router will pay.
 *
 * ⚠️ It quotes through `riskParams().viewQuoter`, which is optional on a
 * deployment and unvalidated. Unset — or set to a real QuoterV2, which cannot
 * survive a STATICCALL — this throws, and `openLeveragedSteps` falls back to the
 * fee-and-tolerance arithmetic rather than sending a ceiling of zero.
 */
export async function quoteLeveredBuy({
  cToken,
  amountOut,
  collFee,
  cbFee,
}: {
  cToken: Address;
  /** Collateral to buy, in its own units — `(L - 1)` seeds. */
  amountOut: bigint;
  collFee: number;
  cbFee: number;
}): Promise<bigint> {
  const params = await publicClient.readContract({ ...lending, functionName: "riskParams" });
  const viewQuoter = params.viewQuoter;
  if (!viewQuoter || viewQuoter === "0x0000000000000000000000000000000000000000")
    throw new Error("This deployment has no view quoter configured.");

  const [amountIn] = await publicClient.readContract({
    address: viewQuoter,
    abi: quoterAbi,
    functionName: "quoteExactOutput",
    args: [leveredBuyPath(cToken, collFee, cbFee), amountOut],
  });
  return amountIn;
}

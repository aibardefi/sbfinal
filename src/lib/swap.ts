/**
 * What a CB → collateral trip costs, in pool fees.
 *
 * This site does not swap. `links.ts` sends people to app.uniswap.org to trade,
 * and the levered open's buy happens inside `CBLending.openLeveragedPosition`,
 * on a path the contract builds and a floor the contract derives from its own
 * TWAP ticks. What is left here is the one thing the *forecast* needs and cannot
 * get anywhere else: how much of that buy the pools take.
 *
 * **Both hops, because the path is two hops.** There is no CB/collateral pool on
 * this chain — every memecoin here is paired against WETH, which is also why the
 * lending contract prices everything through `quoteCollateralInWeth`. So CB
 * reaches CASHCAT as CB → WETH → CASHCAT, and both legs are read from the chain:
 * the collateral leg from `collateralConfigs().poolFee`, the CB leg from `fee()`
 * on the pool the lending contract itself prices against. Both answer 10000
 * today; neither is written down here, because a fee tier typed into a constant
 * is a projection that goes quietly wrong the day a deeper pool is used.
 */

import type { Address } from "viem";
import { DEPLOYMENT, publicClient } from "./chain";
import { lendingAbi } from "./abi";

const poolAbi = [
  { type: "function", name: "fee", stateMutability: "view", inputs: [], outputs: [{ type: "uint24" }] },
] as const;

/**
 * How much of a swap the pools keep, in basis points, for one CB → collateral
 * trip. Two hops, so two fees, and they compound rather than add — 199 bps for
 * two 1% pools, not 200.
 *
 * Named for a trip and not a round trip, which is what it was called while the
 * old loop went round: `openLeveragedPosition` buys once and never sells back,
 * so this is charged `(L - 1)` times over the whole position rather than once
 * per round. The arithmetic is unchanged; the name was describing a function
 * that no longer exists.
 */
export const swapCostBps = (cbFee: number, collFee: number) =>
  10_000 - Math.round(((1 - cbFee / 1_000_000) * (1 - collFee / 1_000_000)) * 10_000);

/** The fee tiers for one CB → collateral trip, both read from the chain. */
export async function swapFees(cToken: Address): Promise<{ cbFee: number; collFee: number }> {
  const [cbFee, config] = await Promise.all([
    publicClient.readContract({ address: DEPLOYMENT.cbPool, abi: poolAbi, functionName: "fee" }),
    publicClient.readContract({
      address: DEPLOYMENT.lending,
      abi: lendingAbi,
      functionName: "collateralConfigs",
      args: [cToken],
    }),
  ]);
  // collateralConfigs returns (pool, poolFee, enabled, minCollateralAmount).
  return { cbFee: Number(cbFee), collFee: Number(config[1]) };
}

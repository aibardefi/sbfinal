/**
 * What a CB → collateral trip costs, and what it would cost right now.
 *
 * This site does not swap. `links.ts` sends people to a DEX to trade, and the
 * levered open's buy happens inside `CBLending.openLeveragedPosition` on a route
 * the contract builds itself. What is left here is what that forecast needs and
 * cannot get anywhere else: how much of the buy the pools take, and — since the
 * buy became exact-OUTPUT — what it will actually charge in $CB.
 *
 * **Both hops, because the route is two hops.** There is no CB/collateral pool
 * on this chain — every memecoin here is paired against ETH, which is also why
 * every route the contract builds and every price it reads goes through a
 * token/ETH pool. So CB reaches a collateral as CB → ETH → collateral, and both
 * legs are read from the chain rather than written down.
 *
 * ⚠️ **THE HAND-BUILT UNISWAP V3 PATH IS GONE, AND IT COULD NOT HAVE SURVIVED.**
 * This file used to pack `cToken | collFee | WETH | cbFee | CB` into path bytes
 * and hand them to a QuoterV2 directly. A V4 pool has no path — it is addressed
 * by a `PoolKey` through a different quoter entirely — and **this deployment's CB
 * pool is V4**, so every levered open would have been sized by a quote that
 * cannot be asked. `CBOracle.hopExactOutput` is the contract's own hop and
 * dispatches on the AMM, which is what `_buyCollateral` calls to plan the very
 * same swap.
 */

import type { Address } from "viem";
import { DEPLOYMENT, publicClient } from "./chain";
import { lendingAbi, oracleAbi, poolFeeOf, type PoolRef } from "./abi";

const lending = { address: DEPLOYMENT.lending, abi: lendingAbi } as const;
const oracle = { address: DEPLOYMENT.oracle, abi: oracleAbi } as const;

/** One leg of the route, in the terms the contract's own quoting call wants. */
export type SwapLeg = {
  ref: PoolRef;
  /**
   * ⚠️ **THE V3 ROUTER ARGUMENT, VERBATIM — 0 ON A V4 POOL.** Passed through to
   * `hopExactOutput` unchanged, where the contract ignores it on V4. It is not
   * "the fee"; use the `…Fee` fields below for arithmetic.
   */
  v3Fee: number;
};

export type SwapRoute = {
  /** The CB/ETH pool, from `cbPool()` — what the contract prices debt against. */
  cb: SwapLeg;
  /** The collateral/ETH pool, from `collateralConfigs().pool`. */
  coll: SwapLeg;
  /**
   * The fee tiers that actually apply, in hundredths of a bip, for arithmetic on
   * this side.
   *
   * ⚠️ **NOT THE SAME NUMBERS AS `v3Fee` ABOVE, and that is the whole reason
   * this field exists.** On a V4 pool the router argument is 0 while the real fee
   * sits in the `PoolKey` — so reading `cbPoolFee()` as the CB fee reports a free
   * swap on this deployment, where the CB pool is V4 at 1%.
   */
  cbFee: number;
  collFee: number;
};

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
  10_000 - Math.round((1 - cbFee / 1_000_000) * (1 - collFee / 1_000_000) * 10_000);

/**
 * Both pools of one CB → collateral trip, read from the chain.
 *
 * ⚠️ **THIS REPLACED `swapFees`, WHICH RETURNED TWO NUMBERS.** The rename is
 * deliberate: a pool is a struct now, so the two fee tiers are no longer enough
 * to describe a route, and a call site that still compiles against two numbers
 * would be one that cannot quote. Everything comes off the lending contract —
 * `cbPool()` and `cbPoolFee()` for the CB leg, `collateralConfigs()` for the
 * collateral leg — because these are the copies the contract itself encodes into
 * its swaps, and the point of reading rather than assuming is to read the one
 * that is used.
 */
export async function swapRoute(cToken: Address): Promise<SwapRoute> {
  const [cbRef, cbV3Fee, config] = await Promise.all([
    publicClient.readContract({ ...lending, functionName: "cbPool" }),
    publicClient.readContract({ ...lending, functionName: "cbPoolFee" }),
    publicClient.readContract({ ...lending, functionName: "collateralConfigs", args: [cToken] }),
  ]);

  const cb: SwapLeg = { ref: cbRef, v3Fee: Number(cbV3Fee) };
  const coll: SwapLeg = { ref: config.pool, v3Fee: Number(config.poolFee) };
  return {
    cb,
    coll,
    cbFee: poolFeeOf(cb.ref, cb.v3Fee),
    collFee: poolFeeOf(coll.ref, coll.v3Fee),
  };
}

/**
 * What buying exactly `amountOut` of collateral will cost in $CB, quoted along
 * the route the contract will actually take.
 *
 * ⚠️ **THIS EXISTS BECAUSE THE BUY IS EXACT-OUTPUT, and the fourth argument of
 * `openLeveragedPosition` is a $CB ceiling rather than a collateral floor.** A
 * floor could be derived from the seed alone — `(L-1)` seeds needs no price,
 * because a multiple is denominated in the seed. A ceiling cannot: it is in the
 * other token, so it needs a price, and a price with the size's impact in it
 * rather than a unit rate.
 *
 * Which rules out the obvious substitutes, in the direction that matters.
 * `windowMaxCB` values collateral at the MINIMUM of four windows and CB at the
 * maximum — deliberately pessimistic about what collateral is worth, which for a
 * COST is the wrong way round: it under-states the $CB needed and hands the
 * router a ceiling it cannot meet, so every levered open reverts. This walks the
 * real curve instead and pays the fees and the impact the router will pay.
 *
 * **Two hops in the contract's own order**, mirroring `_buyCollateral`:
 *   1. the ETH that buying `amountOut` collateral costs — the COLLATERAL pool,
 *      swapping ETH → collateral, so `tokenToWeth` is false;
 *   2. the CB that raising that much ETH costs — the CB pool, swapping
 *      CB → ETH, so `tokenToWeth` is true.
 *
 * ⚠️ `tokenToWeth` is the direction of the SWAP, not of the quote. Flip either
 * one and the quote is for the opposite trade and comes back a plausible number.
 *
 * ⚠️ It needs the deployment's quoters — `quoter`/`viewQuoter` on a V3 hop,
 * `quoterV4` on a V4 one — and `riskParams()` itself reverts on a deployment
 * nobody has configured, **which is the state of this one today.** So this
 * throws far more often than it used to, and `openLeveragedSteps` falls back to
 * the fee-only arithmetic rather than sending a ceiling of zero.
 */
export async function quoteLeveredBuy({
  route,
  cToken,
  amountOut,
}: {
  route: SwapRoute;
  cToken: Address;
  /** Collateral to buy, in its own units — `(L - 1)` seeds. */
  amountOut: bigint;
}): Promise<bigint> {
  /* The live parameters, passed through whole. `hopExactOutput` takes them as an
     argument rather than reading storage, because the oracle is stateless — so
     this is the one place the site hands the contract its own configuration
     back, and it must be the configuration the gate would use. */
  const params = await publicClient.readContract({ ...lending, functionName: "riskParams" });

  // Leg 1: ETH in, to get exactly `amountOut` collateral out.
  const { result: wethIn } = await publicClient.simulateContract({
    ...oracle,
    functionName: "hopExactOutput",
    args: [params, route.coll.ref, route.coll.v3Fee, cToken, false, amountOut],
  });

  // Leg 2: CB in, to get exactly that much ETH out.
  const { result: cbIn } = await publicClient.simulateContract({
    ...oracle,
    functionName: "hopExactOutput",
    args: [params, route.cb.ref, route.cb.v3Fee, DEPLOYMENT.cb, true, wethIn],
  });

  return cbIn;
}

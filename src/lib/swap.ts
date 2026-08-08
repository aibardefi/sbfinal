/**
 * The one Uniswap call this site makes, and the path it makes it on.
 *
 * Everything else about Uniswap here is a *link* — `links.ts` sends people to
 * app.uniswap.org and lets them swap there. This file exists because the loop on
 * the positions screen has to swap inside a sequence of signatures, where
 * bouncing the visitor out to another site between every borrow and every
 * deposit is not a flow anybody finishes.
 *
 * **The router is SwapRouter02, and that was checked rather than assumed.** The
 * two generations differ in a way that silently breaks calldata: the original
 * `SwapRouter` takes a `deadline` inside `ExactInputParams`, `SwapRouter02`
 * moved it out to `multicall(uint256,bytes[])`. Encoding one for the other
 * produces a well-formed transaction that reverts. `0xCaf6…5cb2` has
 * `exactInput((bytes,address,uint256,uint256))` — selector `0xb858183f` — in its
 * bytecode and does *not* have the five-field version's `0xc04b8d59`, so it is
 * the 02. Its `WETH9()` also answers with the same WETH the manifest carries.
 * That check is thirty seconds and is the difference between this working and a
 * visitor paying gas to learn it does not.
 *
 * **The path is two hops, never one.** There is no CB/collateral pool on this
 * chain — every memecoin here is paired against WETH, which is also why the
 * lending contract prices everything through `quoteCollateralInWeth`. So CB
 * reaches CASHCAT as CB → WETH → CASHCAT, and both hops are read from the chain:
 * the collateral leg from `collateralConfigs().poolFee`, the CB leg from `fee()`
 * on the pool the lending contract itself prices against. Both answer 10000
 * today; neither is written down here, because a fee tier typed into a constant
 * is a swap that starts failing the day a deeper pool is used.
 */

import { encodePacked, type Address } from "viem";
import { DEPLOYMENT, publicClient } from "./chain";
import { lendingAbi } from "./abi";

/**
 * SwapRouter02's `exactInput`, and nothing else.
 *
 * `amountOutMinimum` is the only protection on the trade and it is never left at
 * zero by anything in this repo — a zero there is an instruction to accept any
 * price at all, which on a 1% memecoin pool is an invitation.
 */
export const swapRouterAbi = [
  {
    type: "function",
    name: "exactInput",
    stateMutability: "payable",
    inputs: [
      {
        name: "params",
        type: "tuple",
        components: [
          { name: "path", type: "bytes" },
          { name: "recipient", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "amountOutMinimum", type: "uint256" },
        ],
      },
    ],
    outputs: [{ name: "amountOut", type: "uint256" }],
  },
] as const;

const poolAbi = [
  { type: "function", name: "fee", stateMutability: "view", inputs: [], outputs: [{ type: "uint24" }] },
] as const;

/**
 * How much of a swap the pools keep, in basis points, for one CB → collateral
 * trip. Two hops, so two fees, and they compound rather than add.
 *
 * Used for the *preview* only. What the trade actually returns comes from
 * simulating it, which includes price impact this cannot know.
 */
export const roundTripFeeBps = (cbFee: number, collFee: number) =>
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

/**
 * CB → WETH → collateral, packed the way a V3 router reads a path: address, fee,
 * address, fee, address, with nothing between them.
 */
export const cbToCollateralPath = (cToken: Address, cbFee: number, collFee: number) =>
  encodePacked(
    ["address", "uint24", "address", "uint24", "address"],
    [DEPLOYMENT.cb, cbFee, DEPLOYMENT.weth, collFee, cToken]
  );

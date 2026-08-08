/**
 * Leverage looping: borrow to a target ratio, swap the $CB into the collateral,
 * put it back in the same position, and go round again.
 *
 * **All of it happens in one transaction, and none of it happens here.**
 * `CBLending.openPositionLoop` runs the whole cycle inside a single call, so this
 * file is a forecast and a call site and nothing more.
 *
 * That is worth a note, because the obvious client-side version does not work and
 * this repo carried one for a while. The cycle alternates between two contracts,
 * and no batching primitive on this chain spans both: `CBLending` has no
 * `multicall`, SwapRouter02's `multicall` is a `delegatecall` into itself so it
 * batches swaps and nothing else, and Multicall3 is worse than useless — its
 * `aggregate3` runs every call with Multicall3 as `msg.sender`, so `borrowCB`
 * reverts `NotPositionOwner`, and in the version where it did not the borrowed
 * $CB would land in Multicall3's own balance and stay there. Doing it from
 * outside therefore meant a sequence of two approvals and three transactions per
 * round — 62 signatures at the ceiling — that could be abandoned halfway and
 * leave a real, half-built, more indebted position behind.
 *
 * Putting the loop in the lending contract removes all of that. `_openPosition`
 * is reached by a private jump rather than a CALL, so `msg.sender` is still the
 * visitor and the position belongs to them; every ordinary path afterwards works
 * on it and the Positions screen lists it like any other loan.
 */

import type { Address, WalletClient } from "viem";
import { lendingAbi } from "./abi";
import { DEPLOYMENT, publicClient } from "./chain";
import { type CollateralToken } from "./protocol";
import { approvalStep, type Step } from "./tx";

/**
 * The most rounds any control here offers.
 *
 * Written once because it is not only a slider bound: it is also the ceiling on
 * `roundsForMultiple`'s search.
 *
 * The leverage it buys over ten is small and shrinking — the series converges on
 * `1 / (1 - ltv x keep)`, about 4.5x at 79% and a 1.99% round trip, and ten
 * rounds already reach 4.17x. What the last ten rounds mostly add is fees. The
 * cap exists so the dial has an end, not because the end is a good place to be.
 */
export const MAX_ROUNDS = 20;

/**
 * How much to add to the estimate before sending `openPositionLoop`.
 *
 * `eth_estimateGas` measures the call against the state of one block; this call
 * then executes against a later one, and almost everything it does is sensitive
 * to that gap. Each iteration swaps a Uniswap V3 pool, and the cost of a swap
 * depends on how many initialised ticks it crosses — a figure that changes with
 * every trade anyone else makes in between. The oracle reads write observations,
 * the position's storage slots go from cold to warm in an order that shifts, and
 * the loop's own iteration count can differ once headroom is recomputed at the
 * real prices. In practice the estimate came in 1–2% short.
 *
 * 30% is far more than that gap, and deliberately so: on this chain unused gas
 * is refunded, so an over-estimate costs nothing while an under-estimate costs
 * the whole fee for a reverted transaction and leaves no position behind. The
 * only real ceiling is the block limit, and a 20-round loop is nowhere near it.
 *
 * This is not applied globally. Everything else the site sends is a single
 * `borrow`, `approve` or `repay` whose gas is nearly constant, and letting the
 * wallet estimate those keeps its own displayed fee honest.
 */
const GAS_BUFFER_BPS = 3_000n;

const withGasBuffer = (estimate: bigint) => (estimate * (10_000n + GAS_BUFFER_BPS)) / 10_000n;

const lending = { address: DEPLOYMENT.lending, abi: lendingAbi } as const;

/**
 * Whether the deployed contract can do the loop itself.
 *
 * Read from the chain, not written down. `openPositionLoop` arrived in an
 * implementation this proxy had not been pointed at yet, and the difference
 * between "the button is missing" and "the button takes your money and reverts"
 * is this check. It resolves the proxy's ERC-1967 implementation slot and looks
 * for the selector in that implementation's code, so it started answering true
 * the moment the upgrade landed and needed nothing in this repo changed. It
 * stays for the same reason in reverse: an implementation rolled back would turn
 * the button off rather than break it.
 *
 * Cached for the page's lifetime: it is 20 KB of bytecode and the answer only
 * changes on an upgrade, which is a reload away.
 */
const ERC1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** `openPositionLoop(address,uint256,uint256,uint256)`. */
const OPEN_LOOP_SELECTOR = "eebd7612";
let openLoopSupport: Promise<boolean> | undefined;

export function supportsOpenLoop(): Promise<boolean> {
  openLoopSupport ??= (async () => {
    try {
      const slot = await publicClient.getStorageAt({
        address: DEPLOYMENT.lending,
        slot: ERC1967_IMPL_SLOT,
      });
      if (!slot) return false;
      const impl = `0x${slot.slice(26)}` as Address;
      const code = await publicClient.getBytecode({ address: impl });
      return !!code && code.includes(OPEN_LOOP_SELECTOR);
    } catch {
      // A read that failed is not evidence the function is there.
      return false;
    }
  })();
  return openLoopSupport;
}

/**
 * The fewest rounds that reach a given leverage, or the ceiling if none do.
 *
 * Backs the "3x" buttons. Leverage from looping is a converging series — at 79%
 * and a 1.99% round trip it tops out a little over 4.5x however many rounds are
 * added — so a button asking for more than the series can reach gets the ceiling
 * and the modal shows what that actually comes to. Better than offering a 6x
 * that silently behaves as 4.5x.
 */
export function roundsForMultiple(
  multiple: number,
  targetLtv: number,
  feeBps: number,
  maxRounds = MAX_ROUNDS
): number {
  for (let r = 1; r <= maxRounds; r++) {
    if (projectOpenLoop({ collateralWeth: 1, loops: r, targetLtv, feeBps, liqLtv: 90 })
      .collateralMultiple >= multiple) return r;
  }
  return maxRounds;
}

export type OpenLoopProjection = {
  loops: number;
  /** Collateral at the end, as a multiple of the seed deposit. */
  collateralMultiple: number;
  /** Debt at the end, in the same units. */
  debtMultiple: number;
  /** Equity at the end vs the seed. Counts the $CB handed back — see below. */
  equityMultiple: number;
  /** $CB the run returns unswapped, as a multiple of the seed. */
  cbReturnedMultiple: number;
  /** Where it lands. The contract's loop ends ON the target, not under it. */
  finalLtv: number;
  dropToLiquidation: number;
  feeBps: number;
};

/**
 * What `openPositionLoop` does, modelled call for call.
 *
 * Two of its behaviours change the numbers, and both come straight from the
 * contract rather than from a tidier story about what looping ought to do.
 *
 * **The trailing borrow is not swapped.** The contract borrows once at the open
 * and once at the end of every iteration, so `loops` iterations perform `loops`
 * swaps and `loops + 1` borrows — and `if (ctx.pendingCB != 0) CB.safeTransfer`
 * hands that last borrow to the visitor. It is not lost; it is $CB in their
 * wallet, and the equity line below counts it. `loops == 0` is therefore exactly
 * a plain borrow at the target, with equity 1.00x and nothing spent on fees.
 *
 * **It finishes on the target, not below it.** A loop that ended with a deposit
 * would push the ratio down; this one ends with a borrow, which pins it at
 * `targetLtvBps`. That is the more dangerous resting place and the liquidation
 * figure is computed from it.
 *
 * Price impact is not modelled, so every figure here is a best case.
 */
export function projectOpenLoop({
  collateralWeth,
  loops,
  targetLtv,
  feeBps,
  liqLtv,
}: {
  collateralWeth: number;
  loops: number;
  targetLtv: number;
  feeBps: number;
  liqLtv: number;
}): OpenLoopProjection {
  const keep = 1 - feeBps / 10_000;
  const t = targetLtv / 100;
  const c0 = collateralWeth;

  let c = c0;
  // The opening borrow, which is the first iteration's $CB.
  let pending = t * c0;
  let d = pending;

  for (let i = 0; i < loops; i++) {
    if (pending <= 0) break;
    c += pending * keep; // swapped, and deposited
    const borrow = t * c - d;
    if (borrow <= 0) {
      pending = 0;
      break;
    }
    d += borrow;
    pending = borrow;
  }

  const equity = c - d + pending;
  const finalLtv = c > 0 ? (d / c) * 100 : 0;
  return {
    loops,
    collateralMultiple: c0 > 0 ? c / c0 : 0,
    debtMultiple: c0 > 0 ? d / c0 : 0,
    equityMultiple: c0 > 0 ? equity / c0 : 0,
    cbReturnedMultiple: c0 > 0 ? pending / c0 : 0,
    finalLtv,
    dropToLiquidation: finalLtv > 0 ? Math.max(0, (1 - finalLtv / liqLtv) * 100) : 100,
    feeBps,
  };
}

/**
 * Open a levered position — one call, one transaction.
 *
 * Atomic in the way the name always implied: it either builds the position or it
 * reverts and the visitor is exactly where they started.
 *
 * All that is left on this side is an allowance. The contract pulls the seed
 * collateral with `safeTransferFrom`, so one approval has to land first — and it
 * is skipped entirely when the allowance is already there, which is what
 * `approvalStep` is for. So this is two signatures the first time and one
 * thereafter.
 *
 * There is deliberately no slippage argument to pass through. The contract
 * derives each swap's floor from the same TWAP ticks that sized the borrow; a
 * caller-supplied number would be a second opinion the contract has not agreed
 * to, which is the same rule the rest of `protocol.ts` follows about prices.
 */
export async function openLoopSteps({
  wallet,
  account,
  coin,
  lockWei,
  loops,
  targetLtv,
}: {
  wallet: WalletClient;
  account: Address;
  coin: CollateralToken;
  lockWei: bigint;
  loops: number;
  targetLtv: number;
}): Promise<Step[]> {
  /* Basis points, and the contract's own units. `targetLtvBps` is checked
     against MAX_LTV_BPS on chain, so a target over 80% comes back as
     `TargetLtvOutOfBounds` rather than being quietly clamped here. */
  const targetBps = BigInt(Math.round(targetLtv * 100));

  const args = [coin.address, lockWei, targetBps, BigInt(loops)] as const;

  return [
    ...(await approvalStep(wallet, account, coin.address, coin.symbol, lockWei)),
    {
      label: `Opening and looping ${loops}x`,
      run: async () => {
        // Still simulates first, for the same reason everything else here does:
        // the contract's own revert reaches the visitor as a sentence.
        const { request } = await publicClient.simulateContract({
          account,
          ...lending,
          functionName: "openPositionLoop",
          args,
        });

        const gas = await publicClient.estimateContractGas({
          account,
          ...lending,
          functionName: "openPositionLoop",
          args,
        });

        return wallet.writeContract({ ...request, gas: withGasBuffer(gas) });
      },
    },
  ];
}

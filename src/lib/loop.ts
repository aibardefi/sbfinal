/**
 * Levered opening: borrow against the seed, spend all of it buying more of the
 * same collateral, and book the two together as one position.
 *
 * **All of it happens in one transaction, and none of it happens here.**
 * `CBLending.openLeveragedPosition` runs the whole thing inside a single call,
 * so this file is a forecast and a call site and nothing more.
 *
 * That is worth a note, because the obvious client-side version does not work
 * and this repo carried one for a while. The cycle alternates between two
 * contracts, and no batching primitive on this chain spans both: `CBLending` has
 * no `multicall`, SwapRouter02's `multicall` is a `delegatecall` into itself so
 * it batches swaps and nothing else, and Multicall3 is worse than useless — its
 * `aggregate3` runs every call with Multicall3 as `msg.sender`, so `borrowCB`
 * reverts `NotPositionOwner`, and in the version where it did not the borrowed
 * $CB would land in Multicall3's own balance and stay there.
 *
 * **This is not the old loop renamed.** `openPositionLoop` is gone from the
 * deployed implementation. It borrowed and swapped in rounds, converged on the
 * LTV cap wherever you pointed it, and handed back the trailing borrow as $CB.
 * `openLeveragedPosition` borrows once, swaps once, and rests at `(L-1)/L` — so
 * the multiple, not a target ratio, is what the visitor chooses, and nothing is
 * handed back. Every figure below is computed from that shape; none of the
 * round-by-round arithmetic survived.
 */

import type { Address, WalletClient } from "viem";
import { lendingAbi } from "./abi";
import { DEPLOYMENT, publicClient } from "./chain";
import { type CollateralToken } from "./protocol";
import { approvalStep, type Step } from "./tx";

/**
 * How much to add to the estimate before sending `openLeveragedPosition`.
 *
 * `eth_estimateGas` measures the call against the state of one block; this call
 * then executes against a later one, and the expensive part of it is sensitive
 * to that gap. The swap's cost depends on how many initialised ticks it crosses,
 * which changes with every trade anyone else makes in between; the oracle reads
 * write observations, and the position's storage slots go from cold to warm in
 * an order that shifts.
 *
 * 30% is far more than that gap, and deliberately so: on this chain unused gas
 * is refunded, so an over-estimate costs nothing while an under-estimate costs
 * the whole fee for a reverted transaction and leaves no position behind. One
 * swap rather than the old loop's twenty makes the estimate steadier, not
 * exact — the buffer is cheap enough to keep either way.
 *
 * This is not applied globally. Everything else the site sends is a single
 * `borrow`, `approve` or `repay` whose gas is nearly constant, and letting the
 * wallet estimate those keeps its own displayed fee honest.
 */
const GAS_BUFFER_BPS = 3_000n;

const withGasBuffer = (estimate: bigint) => (estimate * (10_000n + GAS_BUFFER_BPS)) / 10_000n;

const lending = { address: DEPLOYMENT.lending, abi: lendingAbi } as const;

/** Basis points, as the contract counts them. */
const BPS = 10_000;

/**
 * Whether the deployed contract can open a levered position, and between which
 * multiples.
 *
 * Read from the chain, not written down, and the reason is on display in this
 * file's history: the function this repo called a month ago no longer exists on
 * the implementation. The difference between "the button is missing" and "the
 * button takes your money and reverts" is this check. It resolves the proxy's
 * ERC-1967 implementation slot and looks for the selector in that
 * implementation's code, so an upgrade that adds it turns the control on with
 * nothing in this repo changed — and one that removes it turns the control off
 * rather than breaking it, which is exactly what has just happened once.
 *
 * The bounds come back with it. They are the ends of the slider, and a slider
 * whose ends disagree with the contract is a control that offers a revert.
 *
 * Cached for the page's lifetime: it is 21 KB of bytecode and the answer only
 * changes on an upgrade, which is a reload away.
 */
const ERC1967_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** `openLeveragedPosition(address,uint256,uint256)`. */
const OPEN_LEVERAGED_SELECTOR = "cdfcbbf7";

export type LeverageSupport = {
  /** Whether the implementation carries `openLeveragedPosition` at all. */
  deployed: boolean;
  /** MIN_LEVERAGE_BPS / MAX_LEVERAGE_BPS, as multiples. 1.0001 and 4.5 today. */
  min: number;
  max: number;
  /** `maxSlippageBps` as a fraction — how far below the TWAP a fill may land. */
  slippage: number;
};

/* The contract's own values, used only when the reads fail. Deliberately the
   conservative end: a slider that offers less than the contract allows costs a
   visitor some leverage, one that offers more costs them a reverted simulate. */
const FALLBACK: Omit<LeverageSupport, "deployed"> = { min: 1.0001, max: 4.5, slippage: 0.02 };

let support: Promise<LeverageSupport> | undefined;

export function leverageSupport(): Promise<LeverageSupport> {
  support ??= (async () => {
    try {
      const slot = await publicClient.getStorageAt({
        address: DEPLOYMENT.lending,
        slot: ERC1967_IMPL_SLOT,
      });
      if (!slot) return { deployed: false, ...FALLBACK };
      const impl = `0x${slot.slice(26)}` as Address;
      const code = await publicClient.getBytecode({ address: impl });
      const deployed = !!code && code.includes(OPEN_LEVERAGED_SELECTOR);
      if (!deployed) return { deployed: false, ...FALLBACK };

      /* Settled, not `all`: an older implementation may carry the function
         without the getters, and losing the whole capability check over a
         missing constant would turn a working button off. */
      const [min, max, slip] = await Promise.allSettled([
        publicClient.readContract({ ...lending, functionName: "MIN_LEVERAGE_BPS" }),
        publicClient.readContract({ ...lending, functionName: "MAX_LEVERAGE_BPS" }),
        publicClient.readContract({ ...lending, functionName: "maxSlippageBps" }),
      ]);
      const bps = (r: PromiseSettledResult<bigint>, fallback: number) =>
        r.status === "fulfilled" && r.value > 0n ? Number(r.value) / BPS : fallback;

      return {
        deployed: true,
        min: bps(min, FALLBACK.min),
        max: bps(max, FALLBACK.max),
        slippage: bps(slip, FALLBACK.slippage),
      };
    } catch {
      // A read that failed is not evidence the function is there.
      return { deployed: false, ...FALLBACK };
    }
  })();
  return support;
}

export type LeverageProjection = {
  /** What was asked for. */
  leverage: number;
  /** Collateral at the end, as a multiple of the seed. Under `leverage`, by the
      swap's cost — the contract buys `(L-1)` seeds worth and the fill is short. */
  collateralMultiple: number;
  /** Debt at the end, in the same units. Exactly `L - 1`: it is sized from the
      TWAP before the swap and does not move with the fill. */
  debtMultiple: number;
  /** Stake at the end vs the seed. Nothing is handed back, so this is all of it. */
  equityMultiple: number;
  /** Where it comes to rest at the expected fill. */
  ltv: number;
  /** Where it comes to rest if the swap fills at the floor the contract allows. */
  worstLtv: number;
  dropToLiquidation: number;
  /** The two pool fees, compounded — see `swap.ts`. */
  feeBps: number;
  /** True when even the expected fill breaks the cap, so the open cannot work. */
  overCap: boolean;
  /** True when only a bad fill breaks it: it will usually go through, and the
      simulate is what settles it. */
  atRisk: boolean;
};

/**
 * What `openLeveragedPosition` does, in the contract's own terms.
 *
 * One borrow, one swap, and an identity worth stating because every number here
 * falls out of it. The contract buys `(L - 1)` seeds worth of collateral and
 * books `seed + bought` against a debt worth `(L - 1)` seeds, so:
 *
 *   collateral = 1 + (L - 1)(1 - cost)      debt = L - 1
 *   stake      = collateral - debt = 1 - (L - 1) · cost
 *   LTV        = debt / collateral
 *
 * The stake line is the one to read twice. The leverage costs exactly `(L - 1)`
 * swap fees before any price has moved — at 4x and a 1.99% trip that is 6% of
 * the deposit gone the instant it opens, and the screen shows it as 0.94x rather
 * than describing it.
 *
 * **The debt does not vary with the fill and the collateral does.** The borrow
 * is quoted from the TWAP; the swap then returns whatever it returns. So a bad
 * fill lands entirely on the collateral side and pushes the real LTV *above*
 * `(L-1)/L`, which is why `worstLtv` is computed at the contract's slippage
 * floor and not at the fee. `_openPosition` re-reads the oracle afterwards and
 * reverts `LtvTooHigh` past 80%, unwinding the swap and the seed pull with it —
 * so the failure is free, but it is a failure, and the screen says which
 * multiples can reach it.
 *
 * Price impact is not modelled beyond the pool fees, so `ltv` is a best case and
 * `worstLtv` is the contract's own worst case. The truth is between them.
 */
export function projectLeverage({
  leverage,
  feeBps,
  slippage,
  maxLtv,
  liqLtv,
}: {
  leverage: number;
  feeBps: number;
  /** `maxSlippageBps` as a fraction. The floor the swap may fill at. */
  slippage: number;
  maxLtv: number;
  liqLtv: number;
}): LeverageProjection {
  const borrowed = Math.max(0, leverage - 1);
  const cost = feeBps / BPS;

  const ltvAt = (fill: number) => {
    const collateral = 1 + borrowed * (1 - fill);
    return collateral > 0 ? (borrowed / collateral) * 100 : 0;
  };

  const collateralMultiple = 1 + borrowed * (1 - cost);
  const ltv = ltvAt(cost);
  /* The swap will not accept a fill below this, so no outcome is worse — but the
     contract's health check does not care why the collateral is short, and at a
     `maxSlippageBps` of 1000 this is what puts the top of the range in reach of
     `LtvTooHigh`. Measured at whichever is worse, since a slippage setting
     tighter than the pool fees does not make the fee go away. */
  const worstLtv = ltvAt(Math.max(cost, slippage));

  return {
    leverage,
    collateralMultiple,
    debtMultiple: borrowed,
    // Nothing is handed back — every borrowed token was spent on collateral.
    equityMultiple: collateralMultiple - borrowed,
    ltv,
    worstLtv,
    dropToLiquidation: ltv > 0 ? Math.max(0, (1 - ltv / liqLtv) * 100) : 100,
    feeBps,
    overCap: ltv > maxLtv,
    atRisk: ltv <= maxLtv && worstLtv > maxLtv,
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
 * There is deliberately no slippage argument to pass through, and the contract
 * would not take one: it derives the swap's floor from the same TWAP ticks that
 * sized the borrow. A caller-supplied number would be a second opinion the
 * contract has not agreed to, which is the same rule the rest of `protocol.ts`
 * follows about prices.
 */
export async function openLeveragedSteps({
  wallet,
  account,
  coin,
  lockWei,
  leverage,
}: {
  wallet: WalletClient;
  account: Address;
  coin: CollateralToken;
  lockWei: bigint;
  /** The multiple, as shown on the slider. Converted to bps here, once. */
  leverage: number;
}): Promise<Step[]> {
  /* The contract's own units, and checked against MIN/MAX_LEVERAGE_BPS on
     chain — so a multiple outside the range comes back as
     `LeverageOutOfBounds` rather than being quietly clamped here. */
  const leverageBps = BigInt(Math.round(leverage * BPS));

  const args = [coin.address, lockWei, leverageBps] as const;

  return [
    ...(await approvalStep(wallet, account, coin.address, coin.symbol, lockWei)),
    {
      label: `Opening at ${leverage.toFixed(2)}x`,
      run: async () => {
        // Still simulates first, for the same reason everything else here does:
        // the contract's own revert reaches the visitor as a sentence. This is
        // also the only thing that can settle whether a fill will clear the LTV
        // cap, which is why the screen warns rather than blocks.
        const { request } = await publicClient.simulateContract({
          account,
          ...lending,
          functionName: "openLeveragedPosition",
          args,
        });

        const gas = await publicClient.estimateContractGas({
          account,
          ...lending,
          functionName: "openLeveragedPosition",
          args,
        });

        return wallet.writeContract({ ...request, gas: withGasBuffer(gas) });
      },
    },
  ];
}

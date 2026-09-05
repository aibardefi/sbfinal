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
 * **Leverage is back on chain (2026-08-26) and this file is wired to it.** It
 * was absent for one implementation, which is why the file survived that gap
 * intact — see `SHOW_LEVERAGE` in `ProtocolSection.tsx` for the switch that hid
 * the UI meanwhile. `leverageSupport()` still checks the live bytecode before
 * anything is offered, and that check is the one that matters: it is made
 * against the chain rather than against a constant somebody has to remember.
 *
 * ⚠️ **THE SELECTOR IS STILL `f8f6e558` AND THE FOURTH ARGUMENT NOW MEANS THE
 * OPPOSITE THING.** It was `minCollateralOut`, a MINIMUM of collateral to
 * receive; it is `maxDebtCB`, a MAXIMUM of $CB to spend. Both are `uint256`, so
 * the selector, the ABI and the type system all accept the stale one — and the
 * two are denominated in different tokens three orders of magnitude apart, so a
 * caller that kept the old number hands over a ceiling ~5000x too small and
 * reverts `Too much requested` every single time. That is the safe direction and
 * it is not a warning; nothing surfaces until somebody presses the button.
 *
 * ⚠️ **THE BUY IS EXACT-OUTPUT NOW, so the cost lands on the DEBT.** The old
 * shape borrowed a fixed amount, spent it all and booked whatever arrived, which
 * put the cost on the collateral and opened a requested 4.5x at 4.430x. The
 * position now holds EXACTLY `L` seeds and owes whatever the buy charged. Every
 * figure in `projectLeverage` follows from that and none of the old arithmetic
 * survived it.
 *
 * **This is not the old loop renamed.** `openPositionLoop` is gone from the
 * deployed implementation. It borrowed and swapped in rounds, converged on the
 * LTV cap wherever you pointed it, and handed back the trailing borrow as $CB.
 * `openLeveragedPosition` borrows once, swaps once, and rests at
 * `(L-1)(1+c)/L` — so the multiple, not a target ratio, is what the visitor
 * chooses, and nothing is handed back. Every figure below is computed from that
 * shape; none of the round-by-round arithmetic survived.
 */

import type { Address, WalletClient } from "viem";
import { lendingAbi, oracleAbi } from "./abi";
import { DEPLOYMENT, publicClient } from "./chain";
import { type CollateralToken } from "./protocol";
import { approvalStep, type Step } from "./tx";
import { quoteLeveredBuy, swapCostBps, swapRoute } from "./swap";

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
/* The valuation family lives here now, not on the lending contract — see
   `chain.ts`. `windowMaxCB` is the only one this file reads. */
const oracle = { address: DEPLOYMENT.oracle, abi: oracleAbi } as const;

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
/**
 * `openLeveragedPosition(address,uint256,uint256,uint256)`.
 *
 * ⚠️ THE FOUR-ARGUMENT ONE. `cdfcbbf7` was the three-argument version and is a
 * DIFFERENT FUNCTION, not an older spelling of this one. Looking for the wrong
 * selector here is not a near miss: a proxy accepts a call to a selector its
 * implementation lacks and reverts with nothing to read, so the check would
 * report the feature missing on a chain that has it, or present on one that
 * cannot take this call shape.
 *
 * ⚠️ **AND IT IS NO LONGER SUFFICIENT ON ITS OWN.** This selector survived the
 * 2026-08-28 change that reversed the meaning of the fourth argument, so finding
 * it proves the call SHAPE is right and says nothing about whether the argument
 * is. There is no on-chain check for that — see the module note. The only
 * defence is that `openLeveragedSteps` simulates before it signs.
 */
const OPEN_LEVERAGED_SELECTOR = "f8f6e558";

export type LeverageSupport = {
  /** Whether the implementation carries `openLeveragedPosition` at all. */
  deployed: boolean;
  /** MIN_LEVERAGE_BPS / MAX_LEVERAGE_BPS, as multiples. 1.0001 and 4.5 today. */
  min: number;
  max: number;
  /**
   * The tolerance the swap's CEILING is built from, as a fraction.
   *
   * ⚠️ NO LONGER READ FROM THE CHAIN. `maxSlippageBps` is gone from the contract
   * — the bound is a caller argument (`maxDebtCB`), and the contract's own note
   * explains why it had to be: no constant large enough to clear the round-trip
   * fee would leave the top of the leverage range reachable, and the right number
   * depends on the fee tiers of whatever is whitelisted. So this is OUR number
   * now, and `DEFAULT_SLIPPAGE_BPS` below is where it comes from.
   */
  slippage: number;
};

/**
 * How far below the expected fill the levered buy may land, ON TOP of the pool
 * fees, in basis points. The default; the sheet lets it be changed.
 *
 * ⚠️ **IT SITS ON TOP OF A QUOTE NOW, NOT ON TOP OF THE FEES.** `quoteLeveredBuy`
 * walks the real curve, so price impact is already in the number this pads —
 * which leaves this covering only the drift between the block that quoted and
 * the block that executes. That makes 300 generous rather than marginal, and it
 * is kept there anyway: an over-wide ceiling costs a retry at worst, and the
 * fee-only fallback path still needs the impact headroom.
 *
 * ⚠️ THIS WAS 100 AND 100 WAS WRONG. It shipped with the reasoning that a tight
 * floor is the safe direction — true as far as it goes, and it ignored the thing
 * this number exists for. Price impact is not a fee: it is the pool's depth
 * against the size of the trade, and the levered buy is `(L - 1)` times the seed
 * through a single memecoin pool. At 4.5x that is 3.5 seeds bought in one hop,
 * and on the pairs this deployment lists the impact alone clears 1% easily. The
 * result was `Too little received` on the router and a levered open that could
 * not be completed at all — the failure is free, but "free" is not the same as
 * "works".
 *
 * 300 is what a working reference implementation of this same screen uses
 * against the same pools, and it is the honest starting point rather than a
 * guess: on thin pairs 3% is nearer the mark than 1%.
 *
 * It stays adjustable because no constant is right for every size. The trade-off
 * to keep in view, in both directions:
 *   - TOO TIGHT and the router refuses. Nothing is spent, nothing is lost but
 *     gas, and the visitor cannot open the position however many times they try.
 *   - TOO LOOSE and a genuinely bad fill goes through. ⚠️ The collateral is fixed
 *     at `L` seeds now, so a bad fill does NOT buy fewer coins — it buys the same
 *     coins for more debt, which pushes the real LTV up into the contract's own
 *     80% check (unwinding everything for gas) or lands just short of it, which
 *     is a worse loan than the one on screen. Same conclusion the old comment
 *     reached by the opposite mechanism, which is exactly why it was worth
 *     rewriting rather than leaving: the reasoning was inverted even though the
 *     advice was not.
 */
export const DEFAULT_SLIPPAGE_BPS = 300;

/* The contract's own values, used only when the reads fail. Deliberately the
   conservative end: a slider that offers less than the contract allows costs a
   visitor some leverage, one that offers more costs them a reverted simulate. */
const FALLBACK: Omit<LeverageSupport, "deployed"> = {
  min: 1.0001,
  max: 4.5,
  slippage: DEFAULT_SLIPPAGE_BPS / BPS,
};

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
      const [min, max] = await Promise.allSettled([
        publicClient.readContract({ ...lending, functionName: "MIN_LEVERAGE_BPS" }),
        publicClient.readContract({ ...lending, functionName: "MAX_LEVERAGE_BPS" }),
      ]);
      const bps = (r: PromiseSettledResult<bigint>, fallback: number) =>
        r.status === "fulfilled" && r.value > 0n ? Number(r.value) / BPS : fallback;

      return {
        deployed: true,
        min: bps(min, FALLBACK.min),
        max: bps(max, FALLBACK.max),
        /* Ours, not the contract's — `maxSlippageBps` no longer exists. */
        slippage: DEFAULT_SLIPPAGE_BPS / BPS,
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
  /**
   * Collateral at the end, as a multiple of the seed.
   *
   * ⚠️ **EXACTLY `L` NOW, and that is the whole of what exact-output changed.**
   * It used to be `1 + (L-1)(1-cost)` — under the multiple, because the swap's
   * shortfall came out of the collateral. The contract NAMES the collateral it
   * buys, so a requested 4.5x really does hold 4.5 seeds. The cost has not gone
   * anywhere; it moved to `debtMultiple`.
   */
  collateralMultiple: number;
  /**
   * Debt at the end, valued in the same seed units — `(L-1)(1+cost)`.
   *
   * ⚠️ **THIS IS THE ONE THAT MOVES WITH THE FILL NOW, and it is the reverse of
   * what this file used to say.** The debt used to be fixed before the swap and
   * the collateral variable; it is the other way round.
   */
  debtMultiple: number;
  /** Stake at the end vs the seed. Nothing is handed back, so this is all of it. */
  equityMultiple: number;
  /** Where it comes to rest at the quoted cost: `(L-1)(1+cost)/L`. */
  ltv: number;
  /**
   * Where it comes to rest if the buy fills all the way out at the ceiling this
   * sheet will actually send.
   *
   * ⚠️ **THIS IS A REAL BOUND, NOT A GUESS, and that is new.** `maxDebtCB` caps
   * the debt at exactly this, and the collateral is fixed at `L` regardless — so
   * no outcome the contract will accept is worse than this number. Previously the
   * worst case was open-ended on the collateral side and this figure was an
   * estimate.
   */
  worstLtv: number;
  dropToLiquidation: number;
  /** The two pool fees, compounded — the FLOOR under `cost`, not `cost` itself. */
  feeBps: number;
  /** What the buy actually costs over the contract's own valuation of what it
      buys, as a fraction. Quoted where possible; the fees alone otherwise. */
  cost: number;
  /** Whether `cost` came from a live quote or is the fee-only lower bound. */
  quoted: boolean;
  /** True when even the quoted cost breaks the cap, so the open cannot work. */
  overCap: boolean;
  /** True when only the ceiling breaks it: it will usually go through, and the
      simulate is what settles it. */
  atRisk: boolean;
};

/**
 * What `openLeveragedPosition` does, in the contract's own terms.
 *
 * One borrow, one exact-output buy, and an identity worth stating because every
 * number here falls out of it. The contract buys EXACTLY `(L - 1)` seeds worth of
 * collateral and books `seed + bought` against whatever the buy charged, so with
 * `c` the buy's cost over the contract's own valuation of that collateral:
 *
 *   collateral = L          debt = (L - 1)(1 + c)
 *   stake      = L - (L - 1)(1 + c)
 *   LTV        = (L - 1)(1 + c) / L
 *
 * ⚠️ **EVERY LINE OF THAT CHANGED ON 2026-08-27 AND THE OLD ONE LOOKS RIGHT.**
 * The previous shape was `collateral = 1 + (L-1)(1-c)`, `debt = L-1`, resting at
 * `(L-1)/L`. Both are plausible, both are simple, and they disagree by about half
 * a percentage point of LTV at a 3% cost — enough to offer a multiple that
 * reverts. The tell is which side the cost lands on: exact-INPUT put it on the
 * collateral, exact-OUTPUT puts it on the debt.
 *
 * The stake line is the one to read twice. The leverage costs `(L - 1) · c`
 * before any price has moved — and `c` is NOT the pool fees. On this deployment's
 * pools a 3.5-seed buy quotes 8.5% over the oracle valuation against 1.99% of
 * fees, because price impact on a shallow memecoin pool dwarfs them. Passing
 * `feeBps` alone here produces a projection that clears 80% comfortably for a
 * multiple the contract then refuses, which is why `cost` is quoted.
 *
 * `_openPosition` re-runs the checks on the real post-state and reverts
 * `LtvTooHigh` past 80%, unwinding the swap and the seed pull with it — so a bad
 * outcome is free, but it is a failure, and the screen says which multiples reach
 * it.
 */
export function projectLeverage({
  leverage,
  feeBps,
  cost,
  slippage,
  maxLtv,
  liqLtv,
}: {
  leverage: number;
  feeBps: number;
  /**
   * The buy's cost over the contract's valuation of what it buys, as a fraction.
   *
   * Quoted by `quoteLeveredBuy` where the deployment has a view quoter, which is
   * the only way to see price impact. Omitted, it falls back to the pool fees —
   * a LOWER BOUND, and `quoted` says so, because a projection built on it is
   * optimistic in the one direction that matters.
   */
  cost?: number;
  /** Tolerance above the quoted cost, as a fraction — the ceiling's headroom. */
  slippage: number;
  maxLtv: number;
  liqLtv: number;
}): LeverageProjection {
  const borrowed = Math.max(0, leverage - 1);
  const fees = feeBps / BPS;
  const quoted = cost !== undefined;
  const c = cost ?? fees;

  // Collateral is exactly `L`; only the debt varies. Both LTVs are that one
  // division at two different costs.
  const ltvAt = (atCost: number) => (leverage > 0 ? (borrowed * (1 + atCost) * 100) / leverage : 0);

  const debtMultiple = borrowed * (1 + c);
  const ltv = ltvAt(c);
  /* The ceiling `openLeveragedSteps` sends is the quoted cost plus this
     tolerance, and `maxDebtCB` makes it a hard bound — the contract cannot book
     more debt than that, and the collateral is `L` either way. So this is the
     worst LTV the transaction can possibly open at, not an estimate of one. */
  const worstLtv = ltvAt((1 + c) * (1 + slippage) - 1);

  return {
    leverage,
    // Exactly the multiple. See the field's own note.
    collateralMultiple: leverage,
    debtMultiple,
    // Nothing is handed back — every borrowed token was spent on collateral.
    equityMultiple: leverage - debtMultiple,
    ltv,
    worstLtv,
    dropToLiquidation: ltv > 0 ? Math.max(0, (1 - ltv / liqLtv) * 100) : 100,
    feeBps,
    cost: c,
    quoted,
    overCap: ltv > maxLtv,
    atRisk: ltv <= maxLtv && worstLtv > maxLtv,
  };
}

/**
 * The ceiling the levered buy will be sent with, in $CB.
 *
 * ⚠️ **THIS WAS `leverageFloor` AND IT RETURNED A COLLATERAL AMOUNT.** The
 * fourth argument of `openLeveragedPosition` reversed meaning, so the number
 * changed token, changed direction and changed magnitude — ~21,289 $CB where the
 * old one said ~3.5 CASHCAT for the same trade. Nothing about the call site's
 * shape catches that; see the module note.
 *
 * Exported so the sheet can SHOW the number it is about to send rather than
 * describing it. That matters more than it sounds: this is the one input on the
 * screen whose consequence is invisible — a tolerance is an abstraction, and
 * "the buy may cost at most 21,928 $CB" is the thing the router will actually
 * compare against.
 *
 * `expected` is `(L - 1)` seeds of collateral, which needs no price at all: the
 * whole point of a multiple is that it is denominated in the seed. Turning that
 * into a $CB ceiling is what needs the quote.
 */
export function leverageCeiling({
  lockWei,
  leverage,
  quotedDebtCB,
  slippageBps,
}: {
  lockWei: bigint;
  leverage: number;
  /** What `quoteLeveredBuy` said the buy costs, in $CB. */
  quotedDebtCB: bigint;
  slippageBps: number;
}): { expected: bigint; maxDebtCB: bigint } {
  const leverageBps = BigInt(Math.round(leverage * BPS));
  const expected =
    leverageBps > BigInt(BPS) ? (lockWei * (leverageBps - BigInt(BPS))) / BigInt(BPS) : 0n;
  /* Rounds UP, and the direction is deliberate: this is a ceiling, so a wei lost
     to truncation is a wei of headroom the router does not have, and the whole
     call reverts for it. */
  const slack = BigInt(Math.max(0, Math.round(slippageBps)));
  const maxDebtCB = (quotedDebtCB * (BigInt(BPS) + slack) + BigInt(BPS) - 1n) / BigInt(BPS);
  return { expected, maxDebtCB };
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
 * ⚠️ **THE FOURTH ARGUMENT IS A $CB CEILING AND USED TO BE A COLLATERAL FLOOR.**
 * The selector did not change with it, so this is the one place in the repo where
 * getting it wrong compiles, type-checks, simulates against the right function
 * and still reverts. `leverageCeiling` builds it and the name says which
 * direction it goes.
 *
 * ⚠️ **IT IS QUOTED, NOT DERIVED, and the difference is not marginal.** The
 * temptation is to size the ceiling the way the old floor was sized: take
 * `(L-1)` seeds, price them off the oracle, add the pool fees. Measured against
 * this deployment's pools that lands ~6.5 percentage points short — a 3.5 CASHCAT
 * buy quotes 21,289 $CB against an oracle-plus-fees estimate of ~20,007 — because
 * price impact on a shallow memecoin pool is several times the fees and no unit
 * price contains it. Every levered open sized that way reverts `Too much
 * requested`, on every attempt, for a reason nothing on screen would explain.
 *
 * So `quoteLeveredBuy` walks the real curve through the deployment's own view
 * quoter, and `slippageBps` is headroom on top of THAT rather than a stand-in for
 * it. The fee-only figure survives as a fallback for a deployment with no view
 * quoter, where a ceiling that is too tight costs a retry and no money.
 *
 * The direction of the risk is worth keeping in mind while reading that. The
 * collateral is fixed at `L` seeds and the debt is what varies, so a loose
 * ceiling does not buy less collateral — it buys the same collateral for more
 * debt, which pushes the real LTV up into the contract's own 80% check and
 * unwinds everything for gas. A tight one costs a retry.
 */
export async function openLeveragedSteps({
  wallet,
  account,
  coin,
  lockWei,
  leverage,
  slippageBps = DEFAULT_SLIPPAGE_BPS,
}: {
  wallet: WalletClient;
  account: Address;
  coin: CollateralToken;
  lockWei: bigint;
  /** The multiple, as shown on the slider. Converted to bps here, once. */
  leverage: number;
  /** Tolerance above the QUOTED cost, in bps. Defaults to
      `DEFAULT_SLIPPAGE_BPS`; the sheet passes the visitor's own. */
  slippageBps?: number;
}): Promise<Step[]> {
  /* The contract's own units, and checked against MIN/MAX_LEVERAGE_BPS on
     chain — so a multiple outside the range comes back as
     `LeverageOutOfBounds` rather than being quietly clamped here. */
  const leverageBps = BigInt(Math.round(leverage * BPS));

  /* What the contract is about to buy: `(L - 1)` seeds worth, in the
     collateral's own units, so no price is needed for the amount itself — the
     whole point of a multiple is that it is denominated in the seed. */
  const expectedBought = (lockWei * (leverageBps - BigInt(BPS))) / BigInt(BPS);

  /* Both pools of the route, read from the chain — the refs the quote needs and
     the fee tiers the fallback needs. A failure here must not silently produce a
     ceiling of zero, so the fees fall back to the worst tier a Uniswap pool
     realistically has (1% twice) rather than to nothing. */
  const route = await swapRoute(coin.address).catch(() => undefined);

  /* What that buy costs in $CB, along the route the contract will take. The
     fallback is the oracle's own valuation of the collateral inflated by the
     pool fees — knowingly short of the truth by whatever the price impact is,
     which is why it is only reached when the quoters cannot be asked. It errs
     tight, so it costs a retry rather than a bad loan.

     ⚠️ The fallback reaches for it far more often on this deployment than it
     used to: `hopExactOutput` needs `riskParams()`, which REVERTS while nothing
     is configured. An unconfigured deployment cannot open a levered position at
     all, so this only decides which revert the visitor is shown. */
  const feeBps = BigInt(swapCostBps(route?.cbFee ?? 10_000, route?.collFee ?? 10_000));
  const windowFallback = async () => {
    const valued = await publicClient.readContract({
      ...oracle,
      functionName: "windowMaxCB",
      args: [DEPLOYMENT.lending, coin.address, expectedBought],
    });
    return (valued * (BigInt(BPS) + feeBps)) / BigInt(BPS);
  };
  const quotedDebtCB = route
    ? await quoteLeveredBuy({ route, cToken: coin.address, amountOut: expectedBought }).catch(
        windowFallback
      )
    : await windowFallback();

  const { maxDebtCB } = leverageCeiling({ lockWei, leverage, quotedDebtCB, slippageBps });

  const args = [coin.address, lockWei, leverageBps, maxDebtCB] as const;

  return [
    ...(await approvalStep(wallet, account, coin.address, coin.symbol, lockWei)),
    {
      label: `Opening at ${leverage.toFixed(2)}x`,
      run: async () => {
        // Still simulates first, for the same reason everything else here does:
        // the contract's own revert reaches the visitor as a sentence. It is also
        // the only thing that can settle whether the resulting debt clears the
        // LTV cap, which is why the screen warns rather than blocks — and the
        // only check on the argument's direction, which nothing on chain catches.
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

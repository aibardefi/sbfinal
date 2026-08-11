"use client";

import { useEffect, useState } from "react";
import { Modal } from "./Modal";
import { TxStatus } from "./TxStatus";
import { LeverageSlider } from "./LeverageSlider";
import { LIQ_LTV, MAX_LTV, riskOf, riskTone } from "@/lib/health";
import { leverageSupport, openLeveragedSteps, projectLeverage, type LeverageSupport } from "@/lib/loop";
import { swapCostBps, swapFees } from "@/lib/swap";
import {
  borrowForLtv,
  describeBorrowError,
  describeError,
  formatAmount,
  type CollateralToken,
  type Market,
} from "@/lib/protocol";
import { useTx } from "@/lib/tx";
import type { Wallet } from "@/lib/wallet";
import { BORROWED } from "./tokens";
import s from "./LoopSetup.module.css";

/**
 * The multiples worth a mark on the slider and a one-tap jump beside it.
 *
 * Landmarks, not the menu. This was a table of `{ multiple, loops }` while
 * `openPositionLoop` existed, because each multiple cost a whole number of
 * rounds and the numbers in between bought nothing — so three buttons were three
 * real outcomes. `openLeveragedPosition` takes `leverageBps`, so every value
 * between them is as buildable as the ones on it, and the slider is what says
 * so. Anything outside the contract's own range is dropped by the slider rather
 * than trimmed here, so this list does not have to know what the range is.
 */
const PRESETS = [2, 3, 4];

/**
 * Opening a levered loan, behind one confirmation.
 *
 * The slider and the numbers under it are the whole face of this: what the
 * position becomes, where it comes to rest, what liquidates it, and what is left
 * of the stake. The long explanation is behind "How it works", because a wall of
 * caveats above the button is a wall nobody reads.
 *
 * The explanation is a second *view* of this modal rather than a modal on top of
 * it. `Modal` registers its Escape and Tab handling on `document` and toggles
 * `inert` on `<main>`; two of them open at once would share one Escape press,
 * and the inner one's cleanup would un-inert the page while the outer was still
 * covering it. One dialog, two faces, is the version that works.
 *
 * Its own `useTx`, deliberately, rather than the borrow form's — the two runs
 * are different shapes, and sharing the state would leave one rendering the
 * other's progress underneath a modal that had closed.
 */
export function LoopSetup({
  open,
  theme,
  wallet,
  coin,
  market,
  lockWei,
  lockLabel,
  targetMultiple,
  onClose,
  onDone,
}: {
  open: boolean;
  theme: "light" | "dark";
  wallet: Wallet;
  coin?: CollateralToken;
  /**
   * For three things and no more: whether $CB can be priced at all (a zero
   * `cbUnitWeth` means the oracle is not answering and no forecast is worth
   * drawing), and the desk's two limits — how much $CB it holds and how much of
   * that one position may owe. The sizing itself is the contract's business:
   * `openLeveragedPosition` quotes its own borrow off its own ticks.
   */
  market?: Market;
  /** The seed deposit, already parsed. The form's borrow amount is not used:
      `openLeveragedPosition` sizes the borrow itself from the multiple. */
  lockWei: bigint;
  lockLabel: string;
  /** Which multiple the borrow form was opened on. The slider starts there. */
  targetMultiple: number;
  onClose: () => void;
  onDone: () => void;
}) {
  /* The chosen multiple, stamped with the one it was opened on — so pressing a
     different button outside re-seeds the slider rather than leaving it where
     the last visit left it, while dragging inside survives a re-render. */
  const [picked, setPicked] = useState<{ from: number; leverage: number }>();
  const [fees, setFees] = useState<{ cbFee: number; collFee: number }>();
  /** undefined while the capability read is in flight. */
  const [support, setSupport] = useState<LeverageSupport>();
  const [explaining, setExplaining] = useState(false);
  const [error, setError] = useState<string>();
  const [planning, setPlanning] = useState(false);
  const { state, send, reset } = useTx();

  useEffect(() => {
    if (!open || !coin || fees) return;
    let cancelled = false;
    void swapFees(coin.address)
      .then((f) => !cancelled && setFees(f))
      .catch(() => !cancelled && setError("Could not read the pool fees for this pair."));
    return () => {
      cancelled = true;
    };
  }, [open, coin, fees]);

  /* Whether the deployed contract has `openLeveragedPosition` at all, and
     between which multiples — asked of the chain rather than assumed. The
     function this file used to call was removed by an upgrade, which is the
     case this check exists for. See `leverageSupport`. */
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void leverageSupport().then((v) => !cancelled && setSupport(v));
    return () => {
      cancelled = true;
    };
  }, [open]);

  const busy = state.phase === "signing" || state.phase === "pending";
  const feeBps = fees ? swapCostBps(fees.cbFee, fees.collFee) : undefined;

  const min = support?.min ?? 1.0001;
  const max = support?.max ?? 4.5;

  /* Pinned into the contract's range here rather than in the slider alone, so
     the figures below and the transaction agree with what is on screen even
     before the bounds have finished loading. */
  const leverage = Math.min(
    max,
    Math.max(min, picked?.from === targetMultiple ? picked.leverage : targetMultiple)
  );

  const cbUnitWeth = market?.cbUnitWeth ?? 0n;

  const plan =
    coin && feeBps !== undefined && support && cbUnitWeth > 0n && lockWei > 0n
      ? projectLeverage({
          leverage,
          feeBps,
          slippage: support.slippage,
          maxLtv: MAX_LTV,
          liqLtv: LIQ_LTV,
        })
      : undefined;

  const tone = riskTone(riskOf(plan?.ltv ?? 0));

  /**
   * What the contract will borrow for this multiple, and whether the desk's
   * concentration limit allows it.
   *
   * `openLeveragedPosition` buys `(L - 1)` seeds worth of collateral, so the
   * debt is `(L - 1)` times the seed's value in $CB — which is exactly
   * `borrowForLtv` at a ratio of `(L - 1) × 100`, quoted through the same unit
   * prices and rounded down the same way. That figure is then checked against
   * `MAX_POSITION_DEBT_BPS` of the inventory like any other borrow, and a
   * levered open is the easiest way to trip it: the multiple, not the amount
   * typed in, is what decides how much is borrowed.
   *
   * Warned about rather than clamped, for the reason the rest of this screen
   * refuses to guess at limits — the cap moves with the inventory between this
   * read and the block the transaction lands in, and the simulate is what
   * settles it. The suggestion below is a floor on what will fit, not a promise.
   */
  const borrowWei =
    coin && market && leverage > 1
      ? borrowForLtv(lockWei, (leverage - 1) * 100, coin, market.cbDecimals, market.cbUnitWeth)
      : 0n;
  const overDeskCap = !!market && borrowWei > 0n && borrowWei > market.positionDebtCap;

  /* The largest multiple whose borrow still fits, for the sentence that says so.
     A ratio of two 18-decimal amounts through doubles: both are far past 2^53
     but the quotient is small, so the error is in the fifteenth digit and the
     result is floored to two decimals anyway. */
  const seedInCB =
    coin && market ? borrowForLtv(lockWei, 100, coin, market.cbDecimals, market.cbUnitWeth) : 0n;
  const fittingLeverage =
    market && seedInCB > 0n
      ? Math.max(min, Math.floor((1 + Number(market.positionDebtCap) / Number(seedInCB)) * 100) / 100)
      : undefined;

  const run = async () => {
    if (!wallet.walletClient || !wallet.account || !coin) return;
    setError(undefined);
    setPlanning(true);
    try {
      const built = await openLeveragedSteps({
        wallet: wallet.walletClient,
        account: wallet.account,
        coin,
        lockWei,
        leverage,
      });
      /* The concentration limit is the likeliest way this refuses, and it
         refuses with two $CB amounts in it — which need the decimals `loop.ts`
         has no reason to know. Attached here rather than threaded through
         `openLeveragedSteps`, and harmless on the approval step because
         `describeBorrowError` ends in `describeError`. */
      const steps = market
        ? built.map((step) => ({
            ...step,
            describe: (e: unknown) => describeBorrowError(e, market.cbDecimals, BORROWED),
          }))
        : built;
      setPlanning(false);
      if (await send(steps)) onDone();
    } catch (e) {
      setPlanning(false);
      setError(describeError(e) ?? "Could not prepare the transaction.");
    }
  };

  if (!open) return null;

  if (explaining) {
    return (
      <Modal theme={theme} open onClose={() => setExplaining(false)} title="How leverage works">
        <div className={s.prose}>
          <p>
            You lock {coin?.symbol ?? "collateral"}. The contract borrows {BORROWED} against it,
            spends <b>all</b> of that {BORROWED} buying more of the same coin, and books the two
            together as one position. Ask for {leverage.toFixed(2)}x and it buys{" "}
            {(leverage - 1).toFixed(2)} more coins for every one you put in.
          </p>
          <p>
            <b>It is one transaction.</b> `openLeveragedPosition` runs the whole thing inside{" "}
            {`CBLending`}, so it either builds the position or reverts and leaves you exactly where
            you started. The loan is yours, not the contract&apos;s — it appears under Positions and
            every ordinary action works on it.
          </p>
          <p>
            <b>You receive nothing.</b> Every borrowed token leaves as collateral, which is the
            point of it. If you want {BORROWED} in your hand, that is the ordinary borrow on the
            screen behind this one.
          </p>
          <p>
            <b>Where it comes to rest is arithmetic, not a choice.</b> {leverage.toFixed(2)}x means{" "}
            {leverage.toFixed(2)} coins of collateral against a debt worth {(leverage - 1).toFixed(2)}{" "}
            of them, so the ratio is {(((leverage - 1) / leverage) * 100).toFixed(1)}% before costs.
            2x is 50%, 3x is 66.7%, 4x is 75%, and the contract&apos;s ceiling of {max}x is 77.8% —
            which is why there is no 5x: 5x is exactly the {MAX_LTV}% limit, so it could never open.
          </p>
          <p>
            <b>The buy pays a swap fee</b>
            {feeBps !== undefined ? ` of ${(feeBps / 100).toFixed(2)}%` : ""}, and it is charged
            whatever the price then does. You pay it on the borrowed part only, so it costs{" "}
            {(leverage - 1).toFixed(2)} times that — which is the whole reason the stake shown is
            under 1.00x before anything has moved.
          </p>
          <p>
            <b>A bad fill lands on you, not on the debt.</b> The borrow is sized from the average
            price; the swap then returns whatever it returns. So less collateral arriving means a
            higher ratio than the arithmetic above, and the contract re-checks it against the{" "}
            {MAX_LTV}% limit afterwards — past that the whole transaction unwinds and you have paid
            only gas.
            {support ? (
              <>
                {" "}
                It will accept a fill up to {(support.slippage * 100).toFixed(1)}% below the average,
                which is the worst case the figures call out.
              </>
            ) : null}
          </p>
          <p className={s.caveat}>
            Every figure assumes that trade moves the pool no further than its fee. A real one does
            move it, and only against you — treat them as a best case. The exit is Close under
            Positions, which sells the collateral back and needs no {BORROWED} in your wallet.
          </p>
        </div>

        <button type="button" className={s.go} onClick={() => setExplaining(false)}>
          Back
        </button>
      </Modal>
    );
  }

  return (
    <Modal theme={theme} open onClose={busy ? () => {} : onClose} title="Open with leverage">
      <p className={s.lede}>
        Locks {lockLabel} and borrows {BORROWED} against it to buy more of the same coin — in one
        transaction. You receive no {BORROWED}; it all becomes collateral.
      </p>

      <LeverageSlider
        value={leverage}
        min={min}
        max={max}
        ltv={plan?.ltv ?? ((leverage - 1) / leverage) * 100}
        tone={tone}
        presets={PRESETS}
        disabled={busy || !support}
        onChange={(next) => setPicked({ from: targetMultiple, leverage: next })}
      />

      {plan ? (
        <dl className={s.readout}>
          <div className={s.rd}>
            <dt>Exposure</dt>
            <dd>
              <b>{plan.collateralMultiple.toFixed(2)}x</b> your {coin?.symbol ?? ""}
            </dd>
          </div>
          <div className={s.rd}>
            <dt>Debt</dt>
            <dd>
              {plan.debtMultiple.toFixed(2)}x the deposit, in {BORROWED}
            </dd>
          </div>
          <div className={s.rd}>
            <dt>Liquidated by a fall of</dt>
            <dd data-tone="danger">{plan.dropToLiquidation.toFixed(1)}%</dd>
          </div>
          {/* Last, and never omitted. This is the number the leverage costs. */}
          <div className={s.rd}>
            <dt>Your stake afterwards</dt>
            <dd data-tone={plan.equityMultiple < 1 ? "danger" : "safe"}>
              {plan.equityMultiple.toFixed(2)}x
            </dd>
          </div>
        </dl>
      ) : (
        <p className={s.muted}>
          {lockWei <= 0n
            ? "Enter an amount to lock first."
            : !support
              ? "Reading the contract…"
              : "Reading the pool fees…"}
        </p>
      )}

      <button type="button" className={s.how} onClick={() => setExplaining(true)}>
        How it works
      </button>

      {/* Only what stops the button working, or what the simulate is about to
          refuse, keeps a sentence out here. Everything else is behind the link
          above. `atRisk` is a warning and not a block on purpose: whether a fill
          clears the cap is settled by the simulate against real pool state, and
          a client-side clamp here would be a second opinion the contract has not
          agreed to — the same rule the rest of this codebase follows. */}
      {error || support?.deployed === false || overDeskCap || plan?.overCap || plan?.atRisk ? (
        <p className={s.warn}>
          {error ??
            (support?.deployed === false
              ? "The lending contract on this chain does not have openLeveragedPosition. Nothing here will send until that upgrade is live."
              : overDeskCap
                ? `${leverage.toFixed(2)}x of this deposit borrows about ${formatAmount(borrowWei, market!.cbDecimals)} ${BORROWED}, and one position may only owe ${formatAmount(market!.positionDebtCap, market!.cbDecimals)} ${BORROWED} — ${market!.positionDebtCapBps / 100}% of what the desk holds. ${fittingLeverage !== undefined && fittingLeverage > min ? `About ${fittingLeverage.toFixed(2)}x fits.` : "Lock less, or use the plain borrow."}`
                : plan?.overCap
                  ? `At ${leverage.toFixed(2)}x this position lands at ${plan.ltv.toFixed(1)}%, past the ${MAX_LTV}% limit. The contract will refuse it — take the multiple down.`
                  : `At ${leverage.toFixed(2)}x this only works if the buy fills well. A fill at the worst price the contract accepts puts it at ${plan!.worstLtv.toFixed(1)}%, past the ${MAX_LTV}% limit, and the whole transaction unwinds — you would pay gas and get no position. Lower multiples have more room.`)}
        </p>
      ) : null}

      <button
        type="button"
        className={s.go}
        onClick={() => void run()}
        disabled={!plan || busy || planning || !wallet.account || support?.deployed !== true}
      >
        {planning
          ? "Preparing…"
          : busy
            ? "Working…"
            : !wallet.account
              ? "Connect a wallet"
              : support?.deployed === false
                ? "Not on this contract yet"
                : !support
                  ? "Checking the contract…"
                  : `Open at ${leverage.toFixed(2)}x`}
      </button>

      <TxStatus state={state} onDismiss={reset} />
    </Modal>
  );
}

/** Amount + symbol, for the sentence at the top. */
export const lockLabelOf = (amount: bigint, coin?: CollateralToken) =>
  coin ? `${formatAmount(amount, coin.decimals)} ${coin.symbol}` : "your collateral";

/** The multiples the borrow screen offers as entry points into the slider. */
export const LEVERAGE_PRESETS = PRESETS;

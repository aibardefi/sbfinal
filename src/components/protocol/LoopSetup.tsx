"use client";

import { useEffect, useState } from "react";
import { Modal } from "./Modal";
import { TxStatus } from "./TxStatus";
import { LIQ_LTV, UI_MAX_LTV, riskOf, riskTone } from "@/lib/health";
import {
  MAX_ROUNDS,
  openLoopSteps,
  projectOpenLoop,
  roundsForMultiple,
  supportsOpenLoop,
} from "@/lib/loop";
import { roundTripFeeBps, swapFees } from "@/lib/swap";
import { describeError, formatAmount, type CollateralToken } from "@/lib/protocol";
import { useTx } from "@/lib/tx";
import type { Wallet } from "@/lib/wallet";
import { BORROWED } from "./tokens";
import s from "./LoopSetup.module.css";

/**
 * Opening a loan and levering it, behind one confirmation.
 *
 * The multiplier buttons on the borrow form pick a number of rounds and open
 * this; the rounds are then the visitor's to change, because the multiple a
 * button promises is a *forecast* and the number of transactions it costs is
 * not. Both are on screen here before anything is signed.
 *
 * Its own `useTx`, deliberately, rather than the borrow form's. The two runs are
 * different lengths and different shapes — one is two signatures, this is three
 * a round on top of an open and two approvals — and sharing the state would
 * leave one of them rendering the other's progress bar underneath a modal that
 * had closed.
 *
 * What this screen refuses to do is show leverage without its price. Every
 * figure below is at *unchanged* prices, so the equity line is the fee bill and
 * nothing else, and the liquidation line is what the position ends up needing to
 * survive. A control that offers 4x and mentions neither is not a shorter
 * version of this one, it is a different product.
 */
export function LoopSetup({
  open,
  theme,
  wallet,
  coin,
  cbUnitWeth,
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
   * Only to know whether $CB can be priced at all — a zero means the oracle is
   * not answering and no forecast is worth drawing. The amounts themselves are
   * the contract's business now, not this screen's.
   */
  cbUnitWeth: bigint;
  /** The opening deposit, already parsed. The form's borrow amount is not used:
      `openPositionLoop` borrows to the target itself, every round. */
  lockWei: bigint;
  lockLabel: string;
  /** The "3x" that was pressed. Rounds are derived from it once fees are known. */
  targetMultiple: number;
  onClose: () => void;
  onDone: () => void;
}) {
  /* Where the dial was dragged to, stamped with the multiple it was dragged
     under. Not "the rounds" — see below. */
  const [moved, setMoved] = useState<{ multiple: number; rounds: number }>();
  const [fees, setFees] = useState<{ cbFee: number; collFee: number }>();
  /** undefined while the capability read is in flight. */
  const [deployed, setDeployed] = useState<boolean>();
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

  /* Whether the deployed contract has `openPositionLoop` at all. Asked of the
     chain rather than assumed, because this ships before the upgrade does — see
     `supportsOpenLoop`. Until it lands the button says so instead of sending a
     transaction into a function that is not there. */
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void supportsOpenLoop().then((ok) => !cancelled && setDeployed(ok));
    return () => {
      cancelled = true;
    };
  }, [open]);

  const busy = state.phase === "signing" || state.phase === "pending";
  const feeBps = fees ? roundTripFeeBps(fees.cbFee, fees.collFee) : undefined;

  /**
   * The round count, derived rather than stored.
   *
   * A multiple is a promise about an outcome; rounds are what it costs, and only
   * the live fee tiers connect the two — so the dial's resting place cannot be
   * known until the fees land. Syncing that into state from an effect is the
   * cascading-render trap React now lints for, and it also has to remember to
   * reset when a different multiple is pressed with this already open.
   *
   * Deriving does both for free. `moved` records what the visitor dragged *and
   * which multiple they dragged it under*, so pressing 4x after nudging the 2x
   * dial re-derives instead of keeping a number that meant something else.
   */
  const rounds =
    moved && moved.multiple === targetMultiple
      ? moved.rounds
      : feeBps !== undefined
        ? roundsForMultiple(targetMultiple, UI_MAX_LTV, feeBps)
        : 3;
  const setRounds = (n: number) => setMoved({ multiple: targetMultiple, rounds: n });

  /* Ten iterations of arithmetic — see the note on the same call in Positions. */
  /**
   * The forecast, from the *unlevered* position: the collateral locked and no
   * debt.
   *
   * The borrow amount on the form behind this modal is deliberately not used.
   * On the levered path the opening borrow is round one's borrow — it goes
   * straight into the first swap — so feeding it in as a starting debt describes
   * a loan that is already at the target with a loop bolted on afterwards. That
   * is what made every round count report 1.00x: the projection saw a position
   * with nothing left to borrow and, quite correctly, forecast nothing.
   */
  const plan =
    coin && feeBps !== undefined && cbUnitWeth > 0n && lockWei > 0n
      ? projectOpenLoop({
          collateralWeth: (Number(lockWei) / 10 ** coin.decimals) * (Number(coin.unitWeth) / 1e18),
          loops: rounds,
          targetLtv: UI_MAX_LTV,
          feeBps,
          liqLtv: LIQ_LTV,
        })
      : undefined;

  const run = async () => {
    if (!wallet.walletClient || !wallet.account || !coin) return;
    setError(undefined);
    setPlanning(true);
    try {
      const built = await openLoopSteps({
        wallet: wallet.walletClient,
        account: wallet.account,
        coin,
        lockWei,
        loops: rounds,
        targetLtv: UI_MAX_LTV,
      });
      setPlanning(false);
      if (await send(built)) onDone();
    } catch (e) {
      setPlanning(false);
      setError(describeError(e) ?? "Could not prepare the transaction.");
    }
  };

  if (!open) return null;

  return (
    <Modal theme={theme} open onClose={busy ? () => {} : onClose} title="Open with leverage">
      <p className={s.lede}>
        Locks {lockLabel}, then borrows {BORROWED} to {UI_MAX_LTV.toFixed(1)}%, swaps it for more{" "}
        {coin?.symbol ?? "collateral"} and puts that back in — {rounds} time
        {rounds === 1 ? "" : "s"}. All of it in one transaction, inside the lending
        contract. The borrow amount on the form is not used here; every borrow goes
        to the limit.
      </p>

      <div className={s.dial}>
        <label className={s.dialLbl} htmlFor="loop-rounds">
          Rounds
        </label>
        <input
          id="loop-rounds"
          className={s.range}
          type="range"
          min={1}
          max={MAX_ROUNDS}
          step={1}
          value={rounds}
          disabled={busy}
          onChange={(e) => setRounds(Number(e.target.value))}
        />
        <output className={s.dialVal}>{rounds}</output>
      </div>

      {plan ? (
        <dl className={s.readout}>
          <div className={s.rd}>
            <dt>Exposure</dt>
            <dd>
              <b>{plan.collateralMultiple.toFixed(2)}x</b> your {coin?.symbol ?? ""}
            </dd>
          </div>
          <div className={s.rd}>
            <dt>Ends at</dt>
            <dd data-tone={riskTone(riskOf(plan.finalLtv))}>{plan.finalLtv.toFixed(1)}% LTV</dd>
          </div>
          <div className={s.rd}>
            <dt>Liquidated by a fall of</dt>
            <dd data-tone="danger">{plan.dropToLiquidation.toFixed(1)}%</dd>
          </div>
          {/* The contract's last borrow is never swapped — it is transferred
              out. Shown because it is a real part of what the visitor ends up
              holding, and leaving it out would make the stake below look worse
              than it is. */}
          <div className={s.rd}>
            <dt>{BORROWED} handed back</dt>
            <dd>{plan.cbReturnedMultiple.toFixed(2)}x the deposit</dd>
          </div>
          {/* Last, and never omitted. This is the number the leverage costs. */}
          <div className={s.rd}>
            <dt>Your stake afterwards</dt>
            <dd data-tone={plan.equityMultiple < 1 ? "danger" : "safe"}>
              {plan.equityMultiple.toFixed(2)}x
            </dd>
          </div>
          <div className={s.rd}>
            <dt>Transactions</dt>
            <dd>1, plus an approval</dd>
          </div>
        </dl>
      ) : (
        <p className={s.muted}>
          {lockWei <= 0n ? "Enter an amount to lock first." : "Reading the pool fees…"}
        </p>
      )}

      <p className={s.warn}>
        {error ??
          (deployed === false
            ? "The lending contract on this chain does not have openPositionLoop yet. Nothing here will send until that upgrade is live."
            : plan
              ? `The ${(plan.feeBps / 100).toFixed(2)}% swap fee is paid on every round, which is why your stake ends at ${plan.equityMultiple.toFixed(2)}x with prices unchanged. It finishes ON the ${UI_MAX_LTV.toFixed(1)}% limit rather than under it, so a ${plan.dropToLiquidation.toFixed(1)}% fall against ${BORROWED} liquidates the lot. ${rounds} is a ceiling, not a promise — the contract stops early if headroom or ${BORROWED} inventory runs out. And these figures price ${rounds} trade${rounds === 1 ? "" : "s"} into one pool as if none of them moved it, so treat them as no better than this.`
              : "Leverage here is borrowing to buy more of the same coin. It multiplies a fall as readily as a rise.")}
      </p>

      <button
        type="button"
        className={s.go}
        onClick={() => void run()}
        disabled={!plan || busy || planning || !wallet.account || deployed !== true}
      >
        {planning
          ? "Preparing…"
          : busy
            ? "Working…"
            : !wallet.account
              ? "Connect a wallet"
              : deployed === false
                ? "Not on this contract yet"
                : deployed === undefined
                  ? "Checking the contract…"
                  : `Open at ${plan ? plan.collateralMultiple.toFixed(2) : "—"}x`}
      </button>

      <TxStatus state={state} onDismiss={reset} />
    </Modal>
  );
}

/** The multiples the borrow form offers, and what each is worth in rounds. */
export const LEVERAGE_STEPS = [2, 3, 4] as const;

/** Amount + symbol, for the sentence at the top. */
export const lockLabelOf = (amount: bigint, coin?: CollateralToken) =>
  coin ? `${formatAmount(amount, coin.decimals)} ${coin.symbol}` : "your collateral";

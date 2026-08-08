"use client";

import { useEffect, useState } from "react";
import { Modal } from "./Modal";
import { TxStatus } from "./TxStatus";
import { LIQ_LTV, UI_MAX_LTV, riskOf, riskTone } from "@/lib/health";
import { openLoopSteps, projectOpenLoop, supportsOpenLoop } from "@/lib/loop";
import { roundTripFeeBps, swapFees } from "@/lib/swap";
import { describeError, formatAmount, type CollateralToken } from "@/lib/protocol";
import { useTx } from "@/lib/tx";
import type { Wallet } from "@/lib/wallet";
import { BORROWED } from "./tokens";
import s from "./LoopSetup.module.css";

/**
 * The three leverage settings, and what each costs in rounds.
 *
 * A fixed table rather than a search. The numbers were derived by walking
 * `projectOpenLoop` upwards until each multiple was reached, at 79% and the live
 * 1.99% round trip: 2 rounds gets 2.37x, 4 gets 3.20x, 9 gets 4.09x. They are
 * pinned rather than recomputed so the button labelled 3x always does the same
 * thing, instead of quietly needing a different number of rounds the day a
 * pool's fee tier changes. If those tiers do move, walk it again — the modal
 * shows the real multiple either way, so a drift would be visible rather than
 * silent.
 *
 * There is no 5x because there is no 5x: the series converges a little over
 * 4.5x, so the button would be a promise the contract cannot keep.
 */
export const LEVERAGE_STEPS: readonly { multiple: number; loops: number }[] = [
  { multiple: 2, loops: 2 },
  { multiple: 3, loops: 4 },
  { multiple: 4, loops: 9 },
];

const loopsFor = (multiple: number) =>
  LEVERAGE_STEPS.find((l) => l.multiple === multiple)?.loops ?? LEVERAGE_STEPS[0].loops;

/**
 * Opening a loan and levering it, behind one confirmation.
 *
 * Three settings and a number for each — the long explanation that used to sit
 * under them is behind "How it works", because a wall of caveats above the
 * button is a wall nobody reads. What stays on the face of it is the arithmetic:
 * what the position becomes, where it lands, what liquidates it, and what is
 * left of the stake. Those are the numbers, not the prose, and they are the part
 * that must not be possible to miss.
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
  /** Which multiple was pressed on the borrow form. */
  targetMultiple: number;
  onClose: () => void;
  onDone: () => void;
}) {
  /* Which setting is chosen, stamped with the one it was opened on so pressing a
     different button outside re-selects rather than keeping a stale choice. */
  const [picked, setPicked] = useState<{ from: number; multiple: number }>();
  const [fees, setFees] = useState<{ cbFee: number; collFee: number }>();
  /** undefined while the capability read is in flight. */
  const [deployed, setDeployed] = useState<boolean>();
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

  /* Whether the deployed contract has `openPositionLoop` at all — asked of the
     chain rather than assumed. See `supportsOpenLoop`. */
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

  const multiple = picked?.from === targetMultiple ? picked.multiple : targetMultiple;
  const loops = loopsFor(multiple);

  const plan =
    coin && feeBps !== undefined && cbUnitWeth > 0n && lockWei > 0n
      ? projectOpenLoop({
          collateralWeth: (Number(lockWei) / 10 ** coin.decimals) * (Number(coin.unitWeth) / 1e18),
          loops,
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
        loops,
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

  if (explaining) {
    return (
      <Modal theme={theme} open onClose={() => setExplaining(false)} title="How looping works">
        <div className={s.prose}>
          <p>
            You lock {coin?.symbol ?? "collateral"}. The contract borrows {BORROWED} against it up
            to {UI_MAX_LTV.toFixed(1)}%, sells that {BORROWED} for more{" "}
            {coin?.symbol ?? "collateral"}, adds it to the same loan, and borrows again — {loops}{" "}
            time{loops === 1 ? "" : "s"}. Each pass buys more of the coin than the last deposit
            could have on its own, which is where the multiple comes from.
          </p>
          <p>
            <b>It is one transaction.</b> `openPositionLoop` runs the whole cycle inside{" "}
            {`CBLending`}, so it either builds the position or reverts and leaves you exactly where
            you started. The loan is yours, not the contract&apos;s — it appears under Positions and
            every ordinary action works on it.
          </p>
          <p>
            <b>Each round pays a swap fee</b>
            {feeBps !== undefined ? ` of ${(feeBps / 100).toFixed(2)}%` : ""}, and that is charged
            whatever the price does. It is why the stake shown is under 1.00x before any price has
            moved. More rounds buy more exposure and less stake, and the gain shrinks each time —
            the series converges a little over 4.5x however many you add.
          </p>
          <p>
            <b>It finishes on the limit, not under it.</b> The last act is a borrow, so the loan
            comes to rest at {UI_MAX_LTV.toFixed(1)}% — the closest to liquidation it is allowed to
            sit. Liquidation is at {LIQ_LTV}%, so the fall shown is all the room there is, and it is
            measured against {BORROWED} rather than against dollars.
          </p>
          <p>
            <b>The number you pick is a ceiling.</b> The contract stops early if borrowing headroom
            or {BORROWED} inventory runs out, and reports how many rounds it actually did.
          </p>
          <p>
            The last borrow is not swapped — it is transferred to you, so you finish holding some{" "}
            {BORROWED} as well as the position. The figures count it.
          </p>
          <p className={s.caveat}>
            Every figure assumes those {loops} trades move the pool not at all. Real trades do move
            it, and only downwards from here — treat them as a best case.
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
        Locks {lockLabel} and borrows {BORROWED} against it, {loops} time
        {loops === 1 ? "" : "s"} over, in one transaction.
      </p>

      <div className={s.choice} role="group" aria-label="How much leverage">
        {LEVERAGE_STEPS.map((step) => (
          <button
            key={step.multiple}
            type="button"
            className={s.opt}
            aria-pressed={multiple === step.multiple}
            disabled={busy}
            onClick={() => setPicked({ from: targetMultiple, multiple: step.multiple })}
          >
            <b>{step.multiple}x</b>
            <small>
              {step.loops} round{step.loops === 1 ? "" : "s"}
            </small>
          </button>
        ))}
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
        </dl>
      ) : (
        <p className={s.muted}>
          {lockWei <= 0n ? "Enter an amount to lock first." : "Reading the pool fees…"}
        </p>
      )}

      <button type="button" className={s.how} onClick={() => setExplaining(true)}>
        How it works
      </button>

      {/* Only the two states that stop the button working keep a sentence out
          here. Everything else moved behind the link above. */}
      {error || deployed === false ? (
        <p className={s.warn}>
          {error ??
            "The lending contract on this chain does not have openPositionLoop yet. Nothing here will send until that upgrade is live."}
        </p>
      ) : null}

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

/** Amount + symbol, for the sentence at the top. */
export const lockLabelOf = (amount: bigint, coin?: CollateralToken) =>
  coin ? `${formatAmount(amount, coin.decimals)} ${coin.symbol}` : "your collateral";

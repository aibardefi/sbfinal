"use client";

import { useEffect, useState } from "react";
import { Modal } from "./Modal";
import { TxStatus } from "./TxStatus";
import { LeverageSlider } from "./LeverageSlider";
import { LIQ_LTV, MAX_LTV, riskOf, riskTone } from "@/lib/health";
import {
  DEFAULT_SLIPPAGE_BPS,
  leverageCeiling,
  leverageSupport,
  openLeveragedSteps,
  projectLeverage,
  type LeverageSupport,
} from "@/lib/loop";
import { quoteLeveredBuy, swapCostBps, swapRoute, type SwapRoute } from "@/lib/swap";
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
  /* ⚠️ THE WHOLE ROUTE, NOT TWO FEE NUMBERS. A pool is a struct now and may be
     on either AMM, so the refs are what the quote needs — and the fee tiers that
     feed `swapCostBps` are not the same numbers the contract's quoting calls
     take, because a V4 pool reports 0 for the router argument while its real fee
     sits in the key. `SwapRoute` carries both, separately, for that reason. */
  const [route, setRoute] = useState<SwapRoute>();
  /** undefined while the capability read is in flight. */
  const [support, setSupport] = useState<LeverageSupport>();
  const [explaining, setExplaining] = useState(false);
  /**
   * The visitor's slippage allowance, as a percentage string so the field can be
   * cleared while typing. Blank and unparseable both fall back to the default.
   *
   * It is an input rather than a constant because the right value is a function
   * of the trade's SIZE against the pool's DEPTH, and this screen changes the
   * size with every drag of the slider — the buy is `(L - 1)` times the seed.
   * A number that clears a 2x open on a deep pair can be refused outright at
   * 4.5x on a thin one.
   */
  const [slipText, setSlipText] = useState(String(DEFAULT_SLIPPAGE_BPS / 100));
  const [error, setError] = useState<string>();
  const [planning, setPlanning] = useState(false);
  const { state, send, reset } = useTx();

  useEffect(() => {
    if (!open || !coin || route) return;
    let cancelled = false;
    void swapRoute(coin.address)
      .then((r) => !cancelled && setRoute(r))
      .catch(() => !cancelled && setError("Could not read the pools for this pair."));
    return () => {
      cancelled = true;
    };
  }, [open, coin, route]);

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
  const feeBps = route ? swapCostBps(route.cbFee, route.collFee) : undefined;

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

  /* Clamped, not validated: 0 is legal and means "any fill", and anything past
     100% would make the floor negative. Parsed leniently so a half-typed "2."
     does not blank the figures under it. */
  const slipPct = Number(slipText.replace(",", "."));
  const slippageBps = Number.isFinite(slipPct)
    ? Math.max(0, Math.min(10_000, Math.round(slipPct * 100)))
    : DEFAULT_SLIPPAGE_BPS;

  /**
   * What the buy will actually cost in $CB, quoted along the route the contract
   * takes.
   *
   * ⚠️ **THIS IS LOAD-BEARING AND THE OBVIOUS SUBSTITUTE IS BADLY WRONG.** Since
   * the buy became exact-output the fourth argument is a $CB ceiling, and sizing
   * it from the oracle price plus the pool fees lands ~6.5 percentage points
   * short on this deployment's pools — a 3.5 CASHCAT buy quotes ~21,289 $CB
   * against a fee-only estimate of ~20,007, because price impact on a shallow
   * memecoin pool is several times the fees. Every levered open sized that way
   * reverts `Too much requested`, every time, for a reason nothing on screen
   * would explain.
   *
   * It also makes the projection honest. The old one fed `feeBps` in as the
   * cost, which showed 4.5x resting under the 80% cap when the real figure is
   * past it — offering a multiple the contract refuses. With the quote in,
   * `overCap` fires on the multiples that genuinely cannot open.
   *
   * Debounced with the amount rather than fired per keystroke: it walks real
   * ticks in two pools.
   */
  const expectedBought =
    lockWei > 0n && leverage > 1
      ? (lockWei * BigInt(Math.round((leverage - 1) * 10_000))) / 10_000n
      : 0n;

  /* Stamped with the inputs it was fetched for, which is this repo's pattern for
     every async read (see `Stamped` in `protocol.ts`) and here it is what keeps
     the effect free of a synchronous `setState`. A quote for a different multiple
     is not stale, it is wrong — it would put the previous size's ceiling behind
     the button — so a mismatched stamp reads as "no quote" rather than as the
     last answer. */
  const [quote, setQuote] = useState<{ key: string; cost: bigint }>();
  const quoteKey =
    open && coin && route && expectedBought > 0n
      ? `${coin.address}:${expectedBought}:${route.collFee}:${route.cbFee}`
      : undefined;

  useEffect(() => {
    if (!quoteKey || !coin || !route) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void quoteLeveredBuy({ route, cToken: coin.address, amountOut: expectedBought })
        .then((cost) => !cancelled && setQuote({ key: quoteKey, cost }))
        /* No view quoter, or a pool that cannot serve the quote. The projection
           falls back to the fee-only cost and says so via `plan.quoted`; the
           transaction itself falls back the same way in `openLeveragedSteps`. */
        .catch(() => {});
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [quoteKey, coin, route, expectedBought]);

  const quotedCostCB = quote && quote.key === quoteKey ? quote.cost : undefined;

  /* The buy's cost as a fraction of what the contract itself says that
     collateral is worth — which is the form `projectLeverage` wants, because the
     LTV it feeds is debt over the same valuation. */
  const seedValueCB =
    coin && market && expectedBought > 0n
      ? borrowForLtv(expectedBought, 100, coin, market.cbDecimals, market.cbUnitWeth)
      : 0n;
  const quotedCost =
    quotedCostCB !== undefined && seedValueCB > 0n
      ? Number(quotedCostCB) / Number(seedValueCB) - 1
      : undefined;

  /* The exact number the router will be given, shown rather than described — a
     tolerance is an abstraction and this is the thing that gets compared. */
  const ceilingPlan =
    coin && quotedCostCB !== undefined && lockWei > 0n && leverage > 1
      ? leverageCeiling({ lockWei, leverage, quotedDebtCB: quotedCostCB, slippageBps })
      : undefined;

  const plan =
    coin && feeBps !== undefined && support && cbUnitWeth > 0n && lockWei > 0n
      ? projectLeverage({
          leverage,
          feeBps,
          cost: quotedCost,
          /* The visitor's own allowance, so "if the fill is poor" describes the
             ceiling this sheet will actually send rather than a default they may
             have changed. */
          slippage: slippageBps / 10_000,
          maxLtv: MAX_LTV,
          liqLtv: LIQ_LTV,
        })
      : undefined;

  const tone = riskTone(riskOf(plan?.ltv ?? 0));

  /**
   * What the contract will borrow for this multiple, and whether the desk's
   * concentration limit allows it.
   *
   * ⚠️ **THE DEBT IS WHAT THE BUY CHARGES, NOT `(L-1)` SEEDS PRICED OFF THE
   * ORACLE.** Since the buy became exact-output the contract names the
   * collateral and lets the cost fall on the debt, so this is the quote — and the
   * two differ by the whole of the price impact, which on these pools is several
   * times the pool fees. The oracle-priced figure is the fallback only, for when
   * there is no quote to be had, and it is knowingly short.
   *
   * That figure is checked against `MAX_POSITION_DEBT_BPS` of the inventory like
   * any other borrow, and a levered open is the easiest way to trip it: the
   * multiple, not the amount typed in, is what decides how much is borrowed.
   *
   * Warned about rather than clamped, for the reason the rest of this screen
   * refuses to guess at limits — the cap moves with the inventory between this
   * read and the block the transaction lands in, and the simulate is what
   * settles it. The suggestion below is a floor on what will fit, not a promise.
   */
  const borrowWei =
    quotedCostCB ??
    (coin && market && leverage > 1
      ? borrowForLtv(lockWei, (leverage - 1) * 100, coin, market.cbDecimals, market.cbUnitWeth)
      : 0n);
  const overDeskCap = !!market && borrowWei > 0n && borrowWei > market.positionDebtCap;

  /* The largest multiple whose borrow still fits, for the sentence that says so.
     A ratio of two 18-decimal amounts through doubles: both are far past 2^53
     but the quotient is small, so the error is in the fifteenth digit and the
     result is floored to two decimals anyway.

     Inflated by the quoted cost, because the debt is: a multiple sized against
     the bare oracle value would be offered as fitting and then refused. */
  const seedInCB =
    coin && market ? borrowForLtv(lockWei, 100, coin, market.cbDecimals, market.cbUnitWeth) : 0n;
  const seedCostCB = seedInCB > 0n ? Number(seedInCB) * (1 + (quotedCost ?? 0)) : 0;
  const fittingLeverage =
    market && seedCostCB > 0
      ? Math.max(min, Math.floor((1 + Number(market.positionDebtCap) / seedCostCB) * 100) / 100)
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
        slippageBps,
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
            <b>Where it comes to rest is arithmetic, not a choice.</b> {leverage.toFixed(2)}x means
            exactly {leverage.toFixed(2)} coins of collateral — the contract names what it buys —
            against a debt of whatever that buy cost. Cost nothing, and the ratio would be{" "}
            {(((leverage - 1) / leverage) * 100).toFixed(1)}%: 2x is 50%, 3x is 66.7%, 4x is 75%.
            That is the floor under it, not the number, because the buy always costs something.
          </p>
          <p>
            <b>What the buy costs is the whole story</b>
            {plan?.quoted ? ` — ${(plan.cost * 100).toFixed(2)}% at today's depth` : ""}, and it is
            mostly not the swap fee
            {feeBps !== undefined ? ` of ${(feeBps / 100).toFixed(2)}%` : ""}. The rest is price
            impact: you are buying {(leverage - 1).toFixed(2)} coins for every one you lock, through
            one memecoin pool, and a bigger multiple moves the price against itself. It lands on the
            debt, so it pushes the ratio up rather than handing you fewer coins — which is also why
            the stake shown is under 1.00x before anything has moved.
            {plan ? (
              <>
                {" "}
                At {leverage.toFixed(2)}x that puts this position at {plan.ltv.toFixed(1)}%
                {plan.overCap
                  ? `, past the ${MAX_LTV}% limit — so it cannot open, whatever the slider allows.`
                  : "."}
              </>
            ) : null}
          </p>
          <p>
            <b>A bad fill lands on the debt, not on the coins.</b> The contract names the
            collateral it buys, so {leverage.toFixed(2)}x really does leave you holding{" "}
            {leverage.toFixed(2)} coins for every one you lock — and whatever that buy costs
            becomes what you owe. So a poor fill shows up as a bigger debt and a higher ratio, not
            as fewer coins, and the contract re-checks that ratio against the {MAX_LTV}% limit
            afterwards — past it the whole transaction unwinds and you have paid only gas.
            {support ? (
              <>
                {" "}
                The most that buy may cost is yours to cap on the previous screen — the contract no
                longer derives a bound — and the figures there spell out the {BORROWED} ceiling
                being sent and where a fill at it would leave the position.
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
        /* The cost-free floor, and only until the quote lands. The real ratio is
           higher by the buy's cost — see the explainer. */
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
          {/* Last of the outcome figures, and never omitted. This is the number
              the leverage costs. */}
          <div className={s.rd}>
            <dt>Your stake afterwards</dt>
            <dd data-tone={plan.equityMultiple < 1 ? "danger" : "safe"}>
              {plan.equityMultiple.toFixed(2)}x
            </dd>
          </div>

          {/**
           * The one input on this sheet, and the one that decides whether the
           * transaction can complete at all.
           *
           * It shipped as a fixed 1% and that was too tight to open anything at
           * the top of the range: the router refused with "Too little received"
           * every time. The fees are subtracted separately and read from the
           * chain, so this covers PRICE IMPACT — the pool's depth against the
           * size of the buy, which is `(L - 1)` times the seed and therefore
           * grows every time the slider moves right. No constant is right for
           * every size, which is why this is a field.
           *
           * The floor is spelled out beside it rather than described. A
           * percentage is an abstraction; the amount of collateral the router
           * will actually compare against is the thing that decides the outcome.
           */}
          <div className={s.rd}>
            <dt>Slippage allowed</dt>
            <dd>
              <input
                className={s.slip}
                type="text"
                inputMode="decimal"
                value={slipText}
                onChange={(e) => setSlipText(e.target.value)}
                disabled={busy}
                aria-label="Slippage allowed, in percent"
              />
              %{" "}
              {plan.quoted
                ? `on top of the ${(plan.cost * 100).toFixed(2)}% the buy is quoted at`
                : `on top of the ${(plan.feeBps / 100).toFixed(2)}% fees`}
            </dd>
          </div>
          {ceilingPlan && market ? (
            /* ⚠️ THE NUMBER CHANGED TOKEN AND DIRECTION. This row used to read
               "the swap must deliver at least N CASHCAT" — a floor on the
               collateral. The contract's fourth argument is a $CB ceiling now,
               so what the router compares against is a debt, and showing the old
               figure would be showing a number that is not sent. */
            <div className={s.rd}>
              <dt>The buy may cost at most</dt>
              <dd>
                {formatAmount(ceilingPlan.maxDebtCB, market.cbDecimals)} {BORROWED}
              </dd>
            </div>
          ) : null}
        </dl>
      ) : (
        <p className={s.muted}>
          {lockWei <= 0n
            ? "Enter an amount to lock first."
            : !support
              ? "Reading the contract…"
              : "Reading the pools…"}
        </p>
      )}

      {plan ? (
        <p className={s.caveat}>
          That allowance has to cover price impact, which the fees do not and which grows with the
          size of the buy — on a thin pair 3% is nearer the mark than 1%. Too tight and the router
          refuses and nothing happens; too loose and a bad fill reaches the {MAX_LTV}% check
          instead. At this ceiling the position would rest at {plan.worstLtv.toFixed(1)}%
          {plan.quoted ? null : ", and the pool fees are standing in for a quote the contract could not give, so treat it as optimistic"}.
        </p>
      ) : null}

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

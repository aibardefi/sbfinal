"use client";

import { useMemo, useState } from "react";
import { DEPLOYMENT, publicClient } from "@/lib/chain";
import { lendingAbi } from "@/lib/abi";
import { UI_MAX_LTV, dropToLiquidation, riskLabel, riskOf, riskTone } from "@/lib/health";
import {
  borrowForLtv,
  collateralForLtv,
  describeBorrowError,
  describeCloseError,
  exactAmount,
  formatAmount,
  formatWeth,
  ltvPercentFor,
  parseAmount,
  shadeForSafety,
  useCloseQuote,
  usePositionBorrowLimit,
  useTokenBalance,
  useWithdrawLimit,
  valueInWeth,
  type Market,
  type Position,
} from "@/lib/protocol";
import { approvalStep, useTx, type Step } from "@/lib/tx";
import type { Wallet } from "@/lib/wallet";
import { BORROWED } from "./tokens";
import { Modal } from "./Modal";
import { Ruler } from "./Ruler";
import { TxStatus } from "./TxStatus";
import s from "./Positions.module.css";

/**
 * Open loans, as the design's sheet, and the Manage popup that acts on one.
 *
 * The rule this component exists to keep, from `public/design/`: **repaying and
 * adding collateral are never blocked.** The 80% cap belongs to borrowing and
 * withdrawing; the other two only ever improve a position, and the contract
 * allows them at any ratio — including past 90%, when they are the only thing
 * between the owner and a liquidation that takes everything. So no action here
 * is disabled on health, and the two safe ones are listed first.
 *
 * What refuses a bad withdrawal is the simulate inside the step, which returns
 * the contract's own `LtvTooHigh` with the real figure in it. Guessing the limit
 * in the UI instead would put a second risk rule beside `riskOf`.
 *
 * The design's "Finished" sub-tab is not built. `positionsOf` returns open loans
 * only — the contract deletes a position when it closes — so a history needs
 * `PositionOpened` + `PositionClosed` + `Liquidated` logs replayed from
 * `deployBlock`. It is worth doing, because today a liquidated loan simply
 * vanishes and the borrower finds out by noticing it is gone.
 */

type Action = "repay" | "add" | "withdraw" | "borrow" | "close";

/* The design's order, and it is not alphabetical or arbitrary: the two that can
   only improve a position sit at the ends, and the two the 80% cap applies to
   are in the middle. Repay is last because it is the default and the eye lands
   on the selected one.

   There is deliberately no Loop or Lever tab here. Levering happens in one
   transaction, through `openLeveragedPosition` on the lending contract, and that
   call opens a new position rather than growing an existing one — so the only
   honest version of such a tab on this sheet was the multi-transaction sequence
   it replaced. To lever an open loan, borrow against it here and open a levered
   one from the borrow screen.

   Close is last because it is the end of the loan rather than a change to it,
   and it is the only tab that takes no amount — it is all-or-nothing by
   construction. It is the exit for a levered position specifically: somebody who
   looped one coin into several times the exposure owes $CB they have never held,
   and every other tab here assumes they can bring some. */
const ACTIONS: { id: Action; label: string; safe: boolean }[] = [
  { id: "add", label: "Add", safe: true },
  { id: "withdraw", label: "Withdraw", safe: false },
  { id: "borrow", label: "Borrow", safe: false },
  { id: "repay", label: "Repay", safe: true },
  { id: "close", label: "Close", safe: true },
];

export function Positions({
  market,
  wallet,
  positions,
  loading,
  error,
  theme,
  onChanged,
  onBorrowAgain,
}: {
  market?: Market;
  wallet: Wallet;
  positions?: Position[];
  loading: boolean;
  error?: string;
  theme: "light" | "dark";
  onChanged: () => void;
  onBorrowAgain: () => void;
}) {
  const [managing, setManaging] = useState<bigint>();

  /* Memoised: the `?? []` would otherwise mint a new array on every render
     while the positions are still loading, and the totals below would recompute
     forever. */
  const rows = useMemo(() => positions ?? [], [positions]);
  const open = rows.length;

  const totals = useMemo(() => {
    let locked = 0n;
    let debt = 0n;
    for (const p of rows) {
      const coin = market?.collateral.find(
        (c) => c.address.toLowerCase() === p.cToken.toLowerCase()
      );
      if (coin) locked += valueInWeth(p.collateralAmount, coin.decimals, coin.unitWeth);
      if (market) debt += valueInWeth(p.debtCB, market.cbDecimals, market.cbUnitWeth);
    }
    return { locked, debt };
  }, [rows, market]);

  if (!wallet.ready) return null;

  if (!wallet.account) {
    return (
      <div className={s.sheet}>
        <div className={s.center}>
          <h2>Nothing to show yet</h2>
          <p>
            Connect a wallet and any loans it holds appear here, each on the same 0–100 ruler as the
            borrow form.
          </p>
          {/* `hasProvider` is true whenever there is anything to offer, and
              WalletConnect needs nothing installed — so this is always shown now.
              The check stays because it is the same gate as the header button,
              and the two should vanish together if connectors ever go again. */}
          {wallet.hasProvider ? (
            <button type="button" className={s.ghost} onClick={wallet.connect}>
              Connect wallet
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (error) return <p className={s.problem}>{error}</p>;
  if (loading && !positions) return <p className={s.muted}>Reading the chain…</p>;

  if (!open) {
    return (
      <div className={s.sheet}>
        <div className={s.center}>
          <h2>No open loans</h2>
          <p>This wallet has nothing borrowed against it.</p>
          <button type="button" className={s.ghost} onClick={onBorrowAgain}>
            Borrow {BORROWED}
          </button>
        </div>
      </div>
    );
  }

  const active = rows.find((p) => p.id === managing);

  return (
    <div className={s.sheet}>
      {/* The design has Open / Finished here. Only Open exists — see the note at
          the top of this file — so this states the count rather than offering a
          second tab that would open on nothing. */}
      <div className={s.pshead}>
        <span className={s.subtab}>
          Open <span className={s.pip}>{open}</span>
        </span>
      </div>

      {/* Column names, wide layout only — see the media query in the stylesheet.
          On a narrow screen each row labels itself and a header would be a row
          of words with nothing under them. */}
      <div className={s.colhead} aria-hidden="true">
        <span>ID</span>
        <span>Locked</span>
        <span>Debt</span>
        <span>LTV</span>
        <span>0 — 80 — 90</span>
        <span />
      </div>

      <ul className={s.list}>
        {rows.map((p) => (
          <Row key={p.id.toString()} position={p} market={market} onManage={() => setManaging(p.id)} />
        ))}
      </ul>

      <div className={s.tally}>
        <span>
          {open} open · {formatWeth(totals.locked)} locked · {formatWeth(totals.debt)} owed
        </span>
        <span className={s.sp} />
        <button type="button" className={s.tallyLink} onClick={onBorrowAgain}>
          Borrow again
        </button>
      </div>

      {active && market ? (
        <Manage
          key={active.id.toString()}
          position={active}
          market={market}
          wallet={wallet}
          theme={theme}
          onClose={() => setManaging(undefined)}
          onDone={() => {
            setManaging(undefined);
            onChanged();
          }}
        />
      ) : null}
    </div>
  );
}

/* ---------------------------------------------------------------------------
   One row
   --------------------------------------------------------------------------- */

function Row({
  position,
  market,
  onManage,
}: {
  position: Position;
  market?: Market;
  onManage: () => void;
}) {
  const coin = market?.collateral.find(
    (c) => c.address.toLowerCase() === position.cToken.toLowerCase()
  );
  const collDecimals = coin?.decimals ?? 18;
  const cbDecimals = market?.cbDecimals ?? 18;
  const ltv = Number(position.ltvBps) / 100;
  const risk = riskOf(ltv);
  const tone = riskTone(risk);
  /* The one action worth putting in front of somebody at a glance. Everything
     else lives behind Manage; this is the one that stops a liquidation. */
  const urgent = risk === "high";

  return (
    <li className={s.row}>
      <span className={s.pid}>#{position.id.toString()}</span>

      <div className={s.locked}>
        <b>
          {formatAmount(position.collateralAmount, collDecimals)} {coin?.symbol ?? "?"}
        </b>
        <small>
          {coin ? formatWeth(valueInWeth(position.collateralAmount, collDecimals, coin.unitWeth)) : "—"}
        </small>
      </div>

      <div className={s.debt}>
        <b>
          {formatAmount(position.debtCB, cbDecimals)} {BORROWED}
        </b>
        <small>
          {market ? formatWeth(valueInWeth(position.debtCB, cbDecimals, market.cbUnitWeth)) : "—"}
        </small>
      </div>

      <div className={s.ltvCell}>
        <span className={s.pltv} data-tone={tone}>
          {ltv.toFixed(1)}%
        </span>
        {/* The word, always, beside the colour. The design leaves a bare red
            number here, which is a state you cannot read without seeing red. */}
        <small className={s.riskWord} data-tone={tone}>
          {riskLabel(risk)}
        </small>
      </div>

      {/* No legend on these: the notches repeat on every row and the words would
          too. The column header says the scale once. */}
      <div className={s.rulerCell}>
        <Ruler ltv={ltv} scale={false} />
      </div>

      <button
        type="button"
        className={urgent ? `${s.action} ${s.actionHot}` : s.action}
        onClick={onManage}
      >
        {urgent ? "Repay now" : "Manage"}
      </button>

      {/* The full sentence only where there is room for it. On the wide layout
          the risk word above carries the same state in one column. */}
      <p className={s.rowRisk} data-tone={tone}>
        {riskLabel(risk)} · a {dropToLiquidation(ltv).toFixed(0)}% fall in {coin?.symbol ?? "the coin"}{" "}
        liquidates you.
      </p>
    </li>
  );
}

/* ---------------------------------------------------------------------------
   Manage
   --------------------------------------------------------------------------- */

function Manage({
  position,
  market,
  wallet,
  theme,
  onClose,
  onDone,
}: {
  position: Position;
  market: Market;
  wallet: Wallet;
  theme: "light" | "dark";
  onClose: () => void;
  onDone: () => void;
}) {
  const [action, setAction] = useState<Action>("repay");
  const [amount, setAmount] = useState("");
  const { state, send, reset } = useTx();

  const coin = market.collateral.find(
    (c) => c.address.toLowerCase() === position.cToken.toLowerCase()
  );
  const collDecimals = coin?.decimals ?? 18;
  const cbDecimals = market.cbDecimals;

  const inCB = action === "repay" || action === "borrow";
  const decimals = inCB ? cbDecimals : collDecimals;
  const symbol = inCB ? BORROWED : (coin?.symbol ?? "");

  const walletBalance = useTokenBalance(
    action === "add" ? coin?.address : action === "repay" ? DEPLOYMENT.cb : undefined,
    wallet.account
  );

  /**
   * How much more this position may owe before it hits the concentration limit.
   *
   * The cap is on the position's **total** debt, so the room here is the cap
   * minus what it already owes — not the cap itself. A loan already at or past
   * it has no room at all, which is a real state: every borrow shrinks the
   * inventory the next one is measured against, so a position can sit above 20%
   * of a smaller pot than the one it was opened from. Nothing about that is
   * dangerous; it simply cannot borrow more, and every exit stays open.
   */
  const capHeadroom =
    market.positionDebtCap > position.debtCB ? market.positionDebtCap - position.debtCB : 0n;

  /**
   * The two gated actions, sized by the contract that knows rather than here.
   *
   * Same reasoning as the Max on the opening form, and the same reason it could
   * is arithmetic again — the executable quote that used to be a separate,
   * non-linear check is a LEG of `maxCB` now, so the whole entry rule is
   * `debt <= maxCB * 80%` and both of these are that multiplication over an
   * `eth_call` to the lending contract itself. `CBLendingLens` is gone.
   *
   * Note they read the position's collateral and debt ON CHAIN, at the block
   * they run in — not this page's copy, which is up to thirty seconds old. That
   * matters most on `borrow`, where the concentration cap is measured against an
   * inventory every other loan is also drawing down.
   *
   * Both are asked for whatever tab is open, not just the one that needs them.
   * The alternative is a hook whose arguments change with a tab, which re-fires
   * on every switch and leaves the Max blank each time somebody looks at it.
   */
  const { limit: borrowLimit, loading: borrowLimitLoading } = usePositionBorrowLimit(
    position.id,
    market
  );
  const { max: withdrawMax, loading: withdrawMaxLoading } = useWithdrawLimit(position.id);

  /* True while the number behind the Max for THIS tab is still being fetched.
     The button is withheld rather than filled from a looser fallback — see the
     note on the opening form's Max. */
  const maxLoading =
    (action === "borrow" && borrowLimitLoading) || (action === "withdraw" && withdrawMaxLoading);

  const max =
    action === "repay"
      ? // Clamped to the wallet, not just the debt: the contract clamps an
        // over-payment down to the debt, but a Max the wallet cannot afford
        // still reverts inside safeTransferFrom, so offer the smaller of the two.
        walletBalance !== undefined && walletBalance < position.debtCB
        ? walletBalance
        : position.debtCB
      : action === "add"
        ? walletBalance
        : action === "withdraw"
          ? /* Never the whole collateral. Positions always carry debt — full
               repayment auto-closes them — so a full withdrawal can never pass
               the health check: zero collateral prices to an infinite ratio.
               `useWithdrawLimit` answers what is actually reclaimable, by
               inverting both legs of the valuation — `maxCollateralForExactOutput`
               is the contract's own inverse of the executable one, which has no
               arithmetic inverse at all. Reclaiming everything goes through Repay
               or Close.

               Shaded, like every boundary figure this site puts behind a button:
               the contract answers on its exact limit and the sizing call and the
               spending call are not in the same block. See `shadeForSafety`. */
            withdrawMax !== undefined
            ? shadeForSafety(withdrawMax)
            : undefined
          : action === "borrow"
            ? /* All three limits at once. The fallback is the inventory pair
                 alone, which is the looser answer — so it is only ever a
                 placeholder while the call is in flight, and `maxLoading` keeps
                 it off the button meanwhile. */
              (borrowLimit
                ? shadeForSafety(borrowLimit.maxBorrowCB)
                : capHeadroom < market.available
                  ? capHeadroom
                  : market.available)
            : undefined;

  const value = parseAmount(amount, decimals);

  // --- what the position looks like afterwards ------------------------------

  const nextCollateral =
    action === "add"
      ? position.collateralAmount + value
      : action === "withdraw"
        ? position.collateralAmount > value
          ? position.collateralAmount - value
          : 0n
        : position.collateralAmount;

  const paid = value > position.debtCB ? position.debtCB : value;
  const nextDebt =
    action === "borrow"
      ? position.debtCB + value
      : action === "repay"
        ? position.debtCB - paid
        : position.debtCB;

  const ltvNow = Number(position.ltvBps) / 100;
  const ltvNext = coin
    ? ltvPercentFor(nextCollateral, nextDebt, coin, cbDecimals, market.cbUnitWeth)
    : 0;
  const closes = action === "repay" && value > 0n && nextDebt === 0n;
  const toneNext = riskTone(riskOf(ltvNext));

  const busy = state.phase === "signing" || state.phase === "pending";
  const overCap = (action === "withdraw" || action === "borrow") && ltvNext > UI_MAX_LTV;
  /* Typed past the desk's limit. The percentage buttons and the ruler are both
     clamped to `max`, so this can only be reached by typing — which is exactly
     why it needs saying rather than silently clamping the field under the
     visitor's cursor. */
  const overDeskCap = action === "borrow" && value > capHeadroom;
  /* Nothing left to borrow at all. Distinct from the ratio being maxed out: the
     collateral may be perfectly healthy and the refusal comes from the size of
     the desk, so the ruler is locked and the note says which. */
  const noRoomToBorrow = action === "borrow" && capHeadroom === 0n;

  // --- the ruler, backwards --------------------------------------------------

  /**
   * The amount that lands this position on a given ratio — the inverse of the
   * readout above, so the ruler can be dragged instead of only watched.
   *
   * Which side of the ratio moves is the whole of it. Repay and Borrow leave the
   * collateral where it is and move the debt; Add and Withdraw leave the debt
   * and move the collateral. Each is then the *difference* from where the
   * position already is, and the wrong direction is not an error to report — it
   * is simply zero, because you cannot repay a negative amount. Dragging right
   * in Repay therefore winds the amount back down to nothing rather than
   * flipping the action under the visitor's hand.
   *
   * All of it is `bigint`. These are `uint256` amounts and a target ratio is a
   * ratio, not a licence to do the arithmetic in doubles — the same reason
   * `exactAmount` exists beside `formatAmount`.
   *
   * The result is clamped to the same `max` the percentage buttons use, so the
   * knob stops where the wallet balance or the debt actually stops. That is
   * honest: the ruler then shows the ratio the transaction would really reach,
   * not the one that was asked for.
   */
  const amountForLtv = (target: number): bigint => {
    if (!coin || market.cbUnitWeth <= 0n) return 0n;
    const clamp = (v: bigint) => (v <= 0n ? 0n : max !== undefined && v > max ? max : v);

    if (action === "repay" || action === "borrow") {
      const targetDebt = borrowForLtv(
        position.collateralAmount,
        target,
        coin,
        cbDecimals,
        market.cbUnitWeth
      );
      return clamp(action === "borrow" ? targetDebt - position.debtCB : position.debtCB - targetDebt);
    }

    /* A target of zero would need infinite collateral, and `collateralForLtv`
       answers 0 for it — correct as a guard, and the opposite of what the far
       left of an Add ruler means. Dragged all the way down, Add means "as much
       as I have", which is what the clamp then supplies. */
    if (target <= 0) return action === "add" ? clamp(max ?? 0n) : 0n;

    const targetColl = collateralForLtv(
      position.debtCB,
      target,
      coin,
      cbDecimals,
      market.cbUnitWeth
    );
    return clamp(
      action === "add"
        ? targetColl - position.collateralAmount
        : position.collateralAmount - targetColl
    );
  };

  /**
   * The band of ratios this action can actually reach.
   *
   * Each of the four moves the ratio one way only: repaying and adding
   * collateral drive it down from where the loan sits, borrowing and withdrawing
   * drive it up. A ruler spanning the whole scale therefore spends most of
   * itself on the side the action cannot express, computing zero — measured on a
   * live loan at 21%, three-quarters of the Repay slider did nothing at all.
   *
   * Bounding it to the reachable side is what makes both ends meaningful: the
   * loan's own ratio is the do-nothing end, and the far end is the most the
   * action can do. Dragging past either pins there rather than falling to zero.
   *
   * Repay and Add run down to 0 because the contract allows them at any ratio —
   * the rule at the top of this file. Borrow and Withdraw stop at the cap,
   * because that is the limit they are subject to.
   */
  const rulerMin = action === "repay" || action === "add" ? 0 : Math.min(ltvNow, UI_MAX_LTV);
  const rulerMax = action === "repay" || action === "add" ? ltvNow : UI_MAX_LTV;

  /* Nothing to drag when the band has no width: a loan already at or over the
     cap can neither borrow nor withdraw, and one that cannot be priced has no
     ratio to move. A control that computes zero everywhere reads as broken
     rather than as refused, so it goes back to being the picture it is on the
     rows and the note underneath says why. */
  const rulerLocked = rulerMax - rulerMin < 0.5 || noRoomToBorrow;

  const submit = async () => {
    if (!wallet.walletClient || !wallet.account || !coin || value <= 0n) return;
    const client = wallet.walletClient;
    const account = wallet.account;
    const lending = { address: DEPLOYMENT.lending, abi: lendingAbi } as const;

    const write = (
      label: string,
      functionName: "repay" | "addCollateral" | "withdrawCollateral" | "borrowCB"
    ): Step => ({
      label,
      run: async () => {
        const { request } = await publicClient.simulateContract({
          account,
          ...lending,
          functionName,
          args: [position.id, value],
        });
        return client.writeContract(request);
      },
      /* Only `borrowCB` can hit the concentration limit, but the override is
         harmless on the other three — `describeBorrowError` ends in
         `describeError`, so every other revert reads exactly as before and a
         closed wallet prompt still returns undefined. */
      describe: (e) => describeBorrowError(e, cbDecimals, BORROWED),
    });

    let steps: Step[] = [];
    if (action === "repay") {
      steps = [
        ...(await approvalStep(client, account, DEPLOYMENT.cb, BORROWED, value)),
        write("Repaying", "repay"),
      ];
    } else if (action === "add") {
      steps = [
        ...(await approvalStep(client, account, coin.address, coin.symbol, value)),
        write("Adding collateral", "addCollateral"),
      ];
    } else if (action === "withdraw") {
      steps = [write("Withdrawing", "withdrawCollateral")];
    } else {
      steps = [write("Borrowing", "borrowCB")];
    }

    if (await send(steps)) onDone();
  };

  const cta = closes
    ? `Repay in full & close #${position.id}`
    : action === "add"
      ? "Add collateral"
      : action === "withdraw"
        ? "Withdraw"
        : action === "borrow"
          ? "Borrow more"
          : "Repay";

  const explain = closes
    ? `Clears the debt. ${formatAmount(position.collateralAmount, collDecimals)} ${coin?.symbol ?? ""} returns and #${position.id} closes.`
    : action === "add"
      ? "More collateral, same debt. Always allowed, at any ratio."
      : action === "withdraw"
        ? "Takes collateral back out. The position must stay under the limit afterwards."
        : action === "borrow"
          ? "More debt against the same collateral."
          : "Pays down part of the debt. Always allowed, at any ratio.";

  return (
    <Modal theme={theme} open onClose={onClose} title={`Position #${position.id}`}>
      <div className={s.seg} role="tablist" aria-label="What to do with this position">
        {ACTIONS.map((a) => (
          <button
            key={a.id}
            type="button"
            role="tab"
            aria-selected={action === a.id}
            className={s.segBtn}
            onClick={() => {
              setAction(a.id);
              setAmount("");
              reset();
            }}
          >
            {a.label}
          </button>
        ))}
      </div>

      {/* Close takes no amount, has no ratio to drag and needs no allowance, so
          it replaces the whole amount-and-ruler body rather than trying to wear
          it. It carries its own transaction state for the same reason — the
          panel below is the only thing that knows how to describe its failures,
          which come with a $CB figure in them. */}
      {action === "close" ? (
        <CloseUsingCollateral
          position={position}
          market={market}
          coin={coin}
          wallet={wallet}
          onDone={onDone}
        />
      ) : (
        <>
      <div className={s.mfield}>
        <div className={s.mfieldTop}>
          <span className={s.lbl}>{ACTIONS.find((a) => a.id === action)?.label}</span>
          <span className={s.sp} />
          <span className={s.tokenStatic}>{symbol}</span>
        </div>
        <input
          className={s.mamount}
          type="text"
          inputMode="decimal"
          placeholder="0"
          aria-label={`Amount to ${action}`}
          value={amount}
          onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,]/g, ""))}
        />
        <div className={s.under}>
          <span>
            {inCB
              ? formatWeth(valueInWeth(value, cbDecimals, market.cbUnitWeth))
              : coin
                ? formatWeth(valueInWeth(value, collDecimals, coin.unitWeth))
                : "—"}
          </span>
          <span className={s.sp} />
          {/* Withheld while the lens is answering, on Borrow and Withdraw. The
              placeholder underneath is the looser of the two figures, so a 100%
              pressed against it would fill the field with an amount the simulate
              refuses — the one thing a Max must never do. Repay and Add are
              sized from the wallet and the debt and never wait. */}
          {maxLoading ? (
            <span className={s.pct} aria-live="polite">
              Sizing…
            </span>
          ) : max !== undefined && max > 0n ? (
            <div className={s.pcts}>
              {[25, 50, 75, 100].map((p) => (
                <button
                  key={p}
                  type="button"
                  className={s.pct}
                  onClick={() => setAmount(exactAmount((max * BigInt(p)) / 100n, decimals))}
                >
                  {p === 100 ? "Max" : `${p}%`}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <div className={s.after}>
        <span className={s.lbl}>After this</span>
        {/* Two ways into the same number: type it above, or drag it here. The
            field and the ruler are not two states to keep in step — the ruler is
            drawn from `ltvNext`, which is computed from the amount, so typing
            moves the knob for free and dragging only ever writes the amount. */}
        <Ruler
          ltv={value > 0n ? ltvNext : ltvNow}
          interactive={!rulerLocked}
          min={rulerMin}
          max={rulerMax}
          label={`Loan to value after this ${action}`}
          onChange={(next) => setAmount(exactAmount(amountForLtv(next), decimals))}
        />

        <dl className={s.readout}>
          <div className={s.rd}>
            <dt>Loan to value</dt>
            <dd>
              {value > 0n ? (
                <span className={s.delta}>
                  <span className={s.was}>{ltvNow.toFixed(1)}%</span>
                  <span aria-hidden="true">→</span>
                  <span data-tone={toneNext}>{ltvNext.toFixed(1)}%</span>
                </span>
              ) : (
                `${ltvNow.toFixed(1)}%`
              )}
            </dd>
          </div>
          <div className={s.rd}>
            <dt>Locked</dt>
            <dd>
              {value > 0n && nextCollateral !== position.collateralAmount ? (
                <span className={s.delta}>
                  <span className={s.was}>{formatAmount(position.collateralAmount, collDecimals)}</span>
                  <span aria-hidden="true">→</span>
                  <span>
                    {formatAmount(nextCollateral, collDecimals)} {coin?.symbol ?? ""}
                  </span>
                </span>
              ) : (
                `${formatAmount(position.collateralAmount, collDecimals)} ${coin?.symbol ?? ""}`
              )}
            </dd>
          </div>
          <div className={s.rd}>
            <dt>Debt</dt>
            <dd>
              {value > 0n && nextDebt !== position.debtCB ? (
                <span className={s.delta}>
                  <span className={s.was}>{formatAmount(position.debtCB, cbDecimals)}</span>
                  <span aria-hidden="true">→</span>
                  <span>
                    {formatAmount(nextDebt, cbDecimals)} {BORROWED}
                  </span>
                </span>
              ) : (
                `${formatAmount(position.debtCB, cbDecimals)} ${BORROWED}`
              )}
            </dd>
          </div>
        </dl>

        <p
          className={s.note}
          data-tone={closes ? "safe" : overCap || overDeskCap || noRoomToBorrow ? "danger" : "calm"}
        >
          {/* "That would leave" is the wrong tense for a loan that is already
              there and has had nothing typed into it. Same fact, said about the
              position rather than about a move nobody has made. */}
          {noRoomToBorrow
            ? `This loan already owes ${formatAmount(position.debtCB, cbDecimals)} ${BORROWED}, and one position may owe at most ${formatAmount(market.positionDebtCap, cbDecimals)} — ${market.positionDebtCapBps / 100}% of what the desk holds. It cannot borrow more until the desk has more to lend. Repaying, adding collateral and closing are unaffected.`
            : rulerLocked && value <= 0n
              ? ltvNow <= 0
                ? `${BORROWED} cannot be priced right now, so there is no ratio to drag. Type an amount instead — the contract checks it either way.`
                : `This loan is already at ${ltvNow.toFixed(1)}%, past the ${UI_MAX_LTV}% limit, so there is nothing to drag here. Repay or add collateral and it comes back.`
              : overCap
                ? `That would leave the position at ${ltvNext.toFixed(1)}%, over the ${UI_MAX_LTV}% limit. The contract will refuse it.`
                : overDeskCap
                  ? `That would take this loan's debt to ${formatAmount(nextDebt, cbDecimals)} ${BORROWED}, over the ${formatAmount(market.positionDebtCap, cbDecimals)} one position may owe. The limit is on the total, not on this borrow — it can take ${formatAmount(capHeadroom, cbDecimals)} more.`
                  : explain}
        </p>
      </div>

      <button
        type="button"
        className={`${s.btn} ${s.primary}`}
        onClick={submit}
        disabled={busy || value <= 0n}
      >
        {busy ? "Working…" : cta}
      </button>

      <TxStatus state={state} onDismiss={reset} />
        </>
      )}
    </Modal>
  );
}

/* ---------------------------------------------------------------------------
   Close using collateral
   --------------------------------------------------------------------------- */

/**
 * How much of the quoted collateral the visitor is willing to lose to the price
 * moving between the quote and the block their transaction lands in.
 *
 * There is no "0%" here on purpose. The floor is derived from a quote taken at
 * one block against a pool anybody may trade in the next, so a floor equal to
 * the quote is a transaction that reverts on any adverse tick — it does not
 * protect harder, it just fails. The other end is bounded too: 5% is the widest
 * offered, because past that the control stops being a safety rail.
 */
const TOLERANCES = [
  { bps: 50, label: "0.5%" },
  { bps: 100, label: "1%" },
  { bps: 300, label: "3%" },
  { bps: 500, label: "5%" },
];

function CloseUsingCollateral({
  position,
  market,
  coin,
  wallet,
  onDone,
}: {
  position: Position;
  market: Market;
  coin?: Market["collateral"][number];
  wallet: Wallet;
  onDone: () => void;
}) {
  const { state, send, reset } = useTx();
  const [toleranceBps, setToleranceBps] = useState(100);

  const busy = state.phase === "signing" || state.phase === "pending";
  /* Held while a close is in flight — see `useCloseQuote`. Re-quoting against a
     position that is mid-close answers "already closed", which would replace a
     correct preview with an error at the moment it succeeds. */
  const { quote, loading, refresh } = useCloseQuote(position.id, wallet.account, busy);

  const collDecimals = coin?.decimals ?? 18;
  const cbDecimals = market.cbDecimals;
  const collSymbol = coin?.symbol ?? "the collateral";

  const returned = quote?.kind === "ok" ? quote.returned : undefined;
  const sold = returned === undefined ? undefined : position.collateralAmount - returned;

  /**
   * What actually gets signed.
   *
   * All `bigint`: this is a `uint256` the router enforces, and taking a
   * percentage of an 18-decimal amount through a double is the rounding that
   * `exactAmount` exists elsewhere in this file to avoid.
   */
  const floor =
    returned === undefined ? undefined : (returned * BigInt(10_000 - toleranceBps)) / 10_000n;

  const submit = async () => {
    if (!wallet.walletClient || !wallet.account || floor === undefined) return;
    const client = wallet.walletClient;
    const account = wallet.account;

    const ok = await send([
      {
        label: "Closing with collateral",
        run: async () => {
          const { request } = await publicClient.simulateContract({
            account,
            address: DEPLOYMENT.lending,
            abi: lendingAbi,
            functionName: "closeUsingCollateral",
            args: [position.id, floor],
          });
          return client.writeContract(request);
        },
        describe: (e) => describeCloseError(e, cbDecimals, BORROWED, collSymbol),
      },
    ]);
    if (ok) onDone();
  };

  /* Not a fault in what was asked for, and not something a different amount
     fixes — this loan is past the point where its own collateral can buy back
     its debt, so there is no quote, no tolerance to pick and no button worth
     showing. Rendering the panel anyway fills it with dashes under a red box,
     which reads as broken rather than as refused. What is left is the one number
     that ends it, which the contract measured by really selling the collateral
     and then throwing the sale away. */
  if (quote?.kind === "short")
    return (
      <p className={s.problem}>
        This loan cannot close this way. Selling all{" "}
        {formatAmount(position.collateralAmount, collDecimals)} {collSymbol} raises less {BORROWED}{" "}
        than the {formatAmount(position.debtCB, cbDecimals)} {BORROWED} it owes — it comes up{" "}
        {formatAmount(quote.shortfall, cbDecimals)} {BORROWED} short. Add that much to your wallet
        and use Repay, or add collateral first and try again.
      </p>
    );

  return (
    <>
      {quote?.kind === "error" ? <p className={s.problem}>{quote.message}</p> : null}

      <div className={s.mfield}>
        <div className={s.mfieldTop}>
          <span className={s.lbl}>You keep</span>
          <span className={s.sp} />
          <span className={s.tokenStatic}>{coin?.symbol ?? ""}</span>
        </div>
        <div className={s.qbig}>
          {returned !== undefined ? formatAmount(returned, collDecimals) : loading ? "…" : "—"}
        </div>
        <div className={s.under}>
          <span>
            {coin && returned !== undefined
              ? formatWeth(valueInWeth(returned, collDecimals, coin.unitWeth))
              : "—"}
          </span>
          <span className={s.sp} />
          <button type="button" className={s.pct} onClick={refresh} disabled={loading || busy}>
            {loading ? "Quoting…" : "Re-quote"}
          </button>
        </div>
      </div>

      <div className={s.after}>
        <span className={s.lbl}>What happens</span>

        <dl className={s.readout}>
          <div className={s.rd}>
            <dt>Debt cleared</dt>
            <dd>
              {formatAmount(position.debtCB, cbDecimals)} {BORROWED}
            </dd>
          </div>
          <div className={s.rd}>
            <dt>{collSymbol} sold for it</dt>
            <dd>{sold !== undefined ? formatAmount(sold, collDecimals) : "—"}</dd>
          </div>
          <div className={s.rd}>
            <dt>Loan to value</dt>
            <dd>
              <span className={s.delta}>
                <span className={s.was}>{(Number(position.ltvBps) / 100).toFixed(1)}%</span>
                <span aria-hidden="true">→</span>
                <span data-tone="safe">closed</span>
              </span>
            </dd>
          </div>
        </dl>

        <div className={s.tolRow}>
          <span className={s.lbl}>Price tolerance</span>
          <span className={s.sp} />
          <div className={s.pcts}>
            {TOLERANCES.map((t) => (
              <button
                key={t.bps}
                type="button"
                className={s.pct}
                aria-pressed={toleranceBps === t.bps}
                data-on={toleranceBps === t.bps ? "" : undefined}
                onClick={() => setToleranceBps(t.bps)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <dl className={s.readout}>
          <div className={s.rd}>
            <dt>You get back at least</dt>
            <dd>
              {floor !== undefined ? `${formatAmount(floor, collDecimals)} ${coin?.symbol ?? ""}` : "—"}
            </dd>
          </div>
        </dl>

        <p className={s.note} data-tone="safe">
          {/* The two things a borrower actually needs to know here: that this
              costs them no $CB, and that the figure above is a real swap rather
              than an average — with the one sentence that says what the
              tolerance is for. */}
          Sells only as much {collSymbol} as the debt costs and returns the rest. You need no{" "}
          {BORROWED} in your wallet, and there is nothing to approve. The figure above is a real
          swap run against the pool at this block, not an average price — if the pool moves before
          your transaction lands, the floor is what protects you: below it the close reverts and the
          loan is untouched.
        </p>
      </div>

      <button
        type="button"
        className={`${s.btn} ${s.primary}`}
        onClick={submit}
        disabled={busy || floor === undefined}
      >
        {busy ? "Working…" : loading && !quote ? "Quoting…" : `Close #${position.id} using collateral`}
      </button>

      <TxStatus state={state} onDismiss={reset} />
    </>
  );
}

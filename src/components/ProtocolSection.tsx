"use client";

import { useId, useMemo, useState } from "react";
import type { Address } from "viem";
import { Modal } from "./protocol/Modal";
import { Positions } from "./protocol/Positions";
import { Ruler } from "./protocol/Ruler";
import { TxStatus } from "./protocol/TxStatus";
/* Only BORROWED now. The roster is still consulted for order, names and
   colours — but in `loadMarket`, where it is applied to what the contract
   returned, rather than here where it used to generate rows of its own. */
import { BORROWED } from "./protocol/tokens";
import { erc20Abi, lendingAbi } from "@/lib/abi";
import { DEPLOYMENT, publicClient } from "@/lib/chain";
import {
  LIQ_LTV,
  MAX_LTV,
  UI_MAX_LTV,
  dropToLiquidation,
  riskLabel,
  riskOf,
  riskTone,
} from "@/lib/health";
import {
  bindingLimit,
  borrowForLtv,
  collateralForLtv,
  describeBorrowError,
  describeError,
  exactAmount,
  formatAmount,
  formatDeviation,
  formatWeth,
  ltvPercentFor,
  parseAmount,
  shadeForSafety,
  useBorrowLimit,
  useMarket,
  usePositions,
  useShortAddress,
  useTokenBalance,
  valueInWeth,
} from "@/lib/protocol";
import {
  BUY_URL,
  TOKEN_ADDRESS,
  collateralBuyUrl,
  externalLinkProps,
  isLive,
} from "@/lib/links";
import { approvalStep, useTx, type Step } from "@/lib/tx";
import { useWallet } from "@/lib/wallet";
import { useEntrance } from "@/lib/useEntrance";
import { ConnectPanel } from "./protocol/ConnectPanel";
import { LEVERAGE_PRESETS, LoopSetup, lockLabelOf } from "./protocol/LoopSetup";
import s from "./ProtocolSection.module.css";
import t from "./protocol/theme.module.css";

/**
 * The kill switch, and it is a real one.
 *
 * It used to change two strings and nothing else, while the footer went on
 * saying "not live" underneath a button labelled "Review borrow" — so the one
 * word that was supposed to arm the screen produced a screen that contradicted
 * itself. Everything that can send a transaction is now behind this, and so is
 * every sentence that claims nothing can be sent.
 *
 * Reads are deliberately outside it. The collateral roster, the inventory and
 * the prices come off chain either way, because a page that invents a coin list
 * is wrong whether or not it can sign.
 *
 * ⚠️ **WHAT THIS DOES NOT ASSERT IS THAT A BORROW WILL SUCCEED, AND ON THE
 * CURRENT DEPLOYMENT IT WILL NOT.** That is exactly why the flag and the claim
 * are separate. Three admin acts stand between a fresh proxy and a working
 * borrow — `riskParams()` set, `collateralTokens()` non-empty, `availableCB()`
 * funded — and none of them is anything this repo can perform.
 *
 * Read off `0xf99c7F27…` rather than assumed: **none of the three has been done
 * yet.** `riskParams()` reverts `RiskParamsUnset`, the collateral roster is
 * empty and the desk holds nothing. The previous deployment reached the
 * configured state late in its life and this one starts over, which is the
 * pattern the screen was built for: it says each condition in its own words
 * rather than presenting a form that cannot submit — `depositBlocker` opens on
 * `configured`, and the coin picker already has the sentence for an empty
 * roster. Live and usable are different claims and this flag only makes the
 * first.
 *
 * ⚠️ There is a fourth condition on this deployment that no admin act clears
 * quickly: the $CB pool cannot serve the two-hour price window yet and reverts
 * `TargetPredatesPool`. It is a V4 pool younger than its own window needs, so it
 * fixes itself with age and with nothing else. See `priceGapOf` in
 * `protocol.ts`.
 *
 * ⚠️ And an abandoned proxy is not merely superseded — the one before last was
 * SWITCHED OFF, its implementation repointed at a 2.8 KB admin-only contract, so
 * every lending read against it reverts with empty data. A site left on a stale
 * address shows a page where everything failed for no stated reason. This
 * redeploy is a cleaner break: the storage layout changed, so it is a different
 * deployment rather than a moved one.
 */
const LIVE = true;

/**
 * Whether the levered open is offered. **On, and the contract now carries it.**
 *
 * The history is worth one line, because it is why the code survived: the v2
 * remake dropped `openLeveragedPosition`, this flag hid the row and the sheet
 * rather than deleting them, and the function came back a day later. Nothing had
 * to be rebuilt. The alternative had already been paid for once — the
 * round-by-round `openPositionLoop` UI was written and thrown away when the
 * contract replaced it with a single swap.
 *
 * ⚠️ **THE SELECTOR IS UNCHANGED AND THE FOURTH ARGUMENT IS NOT.** It is
 * `f8f6e558` either way; what moved is that the argument went from
 * `minCollateralOut`, a floor on collateral, to `maxDebtCB`, a ceiling on $CB.
 * `leverageSupport()` cannot see that — a bytecode check proves the call SHAPE
 * is right and says nothing about the argument — so the only defence is the
 * simulate in `openLeveragedSteps`. See `src/lib/loop.ts`.
 *
 * The real gate stays `leverageSupport()`, which reads the live implementation's
 * bytecode — so this flag is about whether to SHOW the control, and that one is
 * about whether it can work. Verified present on `0xCc959498…`, the current
 * implementation, by selector against its bytecode.
 *
 * ⚠️ `MAX_LEVERAGE_BPS` is 45_000 and the reachable ceiling is well under it.
 * Measured against the PREVIOUS deployment's pools, a 3.5-seed buy cost 5.1%
 * over the oracle's valuation and landed the position at 81.7%, past the 80%
 * cap, while 4x reached 78.8% and cleared. Nothing is whitelisted here yet, so
 * treat those as the shape of the answer rather than the answer. That is a
 * property of whichever pools are listed, not of the
 * contract, which is why the sheet warns from the live projection rather than
 * from the bound.
 */
const SHOW_LEVERAGE = true;

/**
 * Where the ruler starts.
 *
 * Not zero. A form that opens at 0% asks the visitor to invent a ratio before it
 * will tell them anything, and the number most of them invent is the maximum.
 * 60% is the design's own opening position and it leaves a third of the
 * collateral's value as headroom — `dropToLiquidation(60)` is 33%, so the coin
 * has to fall by a third before liquidation.
 *
 * It is a starting point, not a floor or a ceiling: typing into the borrow field
 * or moving the ruler takes it over, and from then on the amount is the
 * visitor's, not ours.
 */
const DEFAULT_LTV = 60;

type Tab = "borrow" | "positions";
type Theme = "light" | "dark";
/** The "add to wallet" chip, which has a failure worth showing — see below. */
type WatchState = "idle" | "adding" | "added" | "failed";
/** Which amount the visitor pinned. The ruler moves the other one. */
type Pin = "lock" | "borrow";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * Page 1: the borrow desk.
 *
 * Laid out from `design/borrow-screen.prototype.html` — the approved source
 * rather than a screenshot of it. Two fields with the ratio between them, not
 * one field and a percentage: the design's argument is that "lock this, receive
 * that" *is* the transaction, and a lone percentage leaves the visitor to do the
 * multiplication.
 *
 * Three things in the prototype are deliberately not ported, all of them noted
 * in `design/README.md`: an invented contract address, a `.example` explorer
 * that does not resolve, and a DEX link carrying neither chain nor output token.
 * The last is the most dangerous of the three on a memecoin site — `BUY_URL` in
 * `src/lib/links.ts` is what replaces it.
 */
export function ProtocolSection() {
  const ref = useEntrance<HTMLElement>();
  const lockId = useId();
  const borrowId = useId();

  const [tab, setTab] = useState<Tab>("borrow");
  const [theme, setTheme] = useState<Theme>("light");
  const [chosen, setChosen] = useState<Address>();
  const [lock, setLock] = useState("");
  const [borrow, setBorrow] = useState("");
  /* Until the borrow amount is the visitor's own, it is derived from the lock at
     DEFAULT_LTV. Tracked rather than written into state on every keystroke so a
     late price, a coin change or a cleared field all resolve on the next render
     instead of needing an effect to chase them. */
  const [borrowTouched, setBorrowTouched] = useState(false);
  const [pin, setPin] = useState<Pin>("lock");
  const [picking, setPicking] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [soon, setSoon] = useState(false);
  const [copied, setCopied] = useState(false);
  const [watch, setWatch] = useState<WatchState>("idle");
  /* Which multiple was pressed, and therefore whether the leverage sheet is up.
     The multiple rather than a boolean, because the sheet derives its round
     count from it and pressing a different one while it is open must re-derive. */
  const [levering, setLevering] = useState<number>();

  /* The wallet is whole again — `Providers` owns the account, the chain and the
     panel's open state, so this screen no longer patches `connect` on the way
     past. `wallet.connect()` opens the panel from anywhere; only the panel itself
     connects. The theme still has to be handed down, because `Modal` portals to
     `<body>` where the `--p1-*` tokens are not declared. */
  const wallet = useWallet();
  const market = useMarket();
  const positions = usePositions(LIVE ? wallet.account : undefined);
  const tx = useTx();
  const shortAccount = useShortAddress(wallet.account);

  const collateral = useMemo(() => market.data?.collateral ?? [], [market.data]);
  /* Default to the first coin the contract will still open a position against,
     not simply the first in the list: a disabled coin at index 0 would greet
     every visitor with a form that cannot be submitted. */
  const coin = useMemo(
    () =>
      collateral.find((c) => c.address === chosen) ??
      collateral.find((c) => c.enabled) ??
      collateral[0],
    [collateral, chosen]
  );

  const balance = useTokenBalance(LIVE ? coin?.address : undefined, wallet.account);

  const cbDecimals = market.data?.cbDecimals ?? 18;
  const cbUnitWeth = market.data?.cbUnitWeth ?? 0n;

  const lockWei = coin ? parseAmount(lock, coin.decimals) : 0n;

  /* The field's value, derived while untouched. Deriving rather than storing is
     what makes "type a lock amount and the borrow follows at 60%" survive the
     prices arriving a second later, or the coin being swapped underneath it. */
  const borrowValue =
    borrowTouched || !coin || lockWei <= 0n || cbUnitWeth <= 0n
      ? borrow
      : exactAmount(borrowForLtv(lockWei, DEFAULT_LTV, coin, cbDecimals, cbUnitWeth), cbDecimals);

  const borrowWei = parseAmount(borrowValue, cbDecimals);

  const ltv = coin ? ltvPercentFor(lockWei, borrowWei, coin, cbDecimals, cbUnitWeth) : 0;
  const risk = riskOf(ltv);
  const tone = riskTone(risk);
  const drop = dropToLiquidation(ltv);

  /**
   * The most $CB this form can actually get — asked of the contract that knows,
   * not computed here.
   *
   * ⚠️ **THIS USED TO BE ARITHMETIC AND CANNOT BE ANY MORE.** The old version
   * took the smallest of three numbers this file could work out: the ratio at
   * the UI cap, the desk's inventory, and the 20% concentration limit. That was
   * complete when the LTV was the only rule. It is not: check 3 quotes the real
   * liquidation route through QuoterV2 — both pool fees, every tick the sale
   * would cross, the price impact of the size — and it is NON-LINEAR in the
   * amount, so there is no unit price to scale and nothing on this side can see
   * it. A Max that ignored it is a number the simulate refuses, which is the one
   * thing a Max button must never be.
   *
   * ⚠️ **AND IT IS ARITHMETIC AGAIN, BECAUSE THE RULE COLLAPSED BACK INTO ONE
   * COMPARISON.** The coverage quote did not go away — it became a LEG of
   * `maxCB`, the single valuation the gate divides against — so the whole entry
   * rule is `debt <= maxCB * 80%`. `useBorrowLimit` asks the contract for
   * `maxCB` and multiplies, which is not a mirror of the gate but its own two
   * operands. The lens is gone with the checks it inverted.
   *
   * The fallback while the call is in flight is the window-leg arithmetic,
   * shaded by `UI_MAX_LTV`. That is deliberately the LOOSER answer — it cannot
   * see the executable leg — and it is why `overLimit` below is checked against
   * the contract's figure only: a fallback that blocked would refuse borrows the
   * contract would have taken, every time the call was slow.
   */
  const { limit, loading: limitLoading } = useBorrowLimit(
    LIVE ? coin?.address : undefined,
    lockWei,
    0n,
    market.data
  );

  /* `borrowForLtv` is already asked for the shaded ratio, so the fallback needs
     no further shading; the contract answers on its exact boundary and does. See
     `shadeForSafety` for why a boundary figure is the wrong thing to put behind
     a button. */
  const ltvMaxBorrowWei = coin ? borrowForLtv(lockWei, UI_MAX_LTV, coin, cbDecimals, cbUnitWeth) : 0n;
  const maxBorrowWei = limit ? shadeForSafety(limit.maxBorrowCB) : ltvMaxBorrowWei;

  /**
   * Over what the contract would allow, and which of the three limits says so.
   *
   * ⚠️ **THREE, NOT FOUR, AND THE ONE THAT WENT IS THE ONE THAT MOST NEEDED
   * NAMING.** `coverage` had the best sentence on this screen — that the pool's
   * depth was binding and locking more of the same coin would make it worse — and
   * it no longer has an error of its own to hang on, because the executable quote
   * is folded into the ratio. The advice survives inside `LtvTooHigh`'s sentence
   * in `describeError`, which is where it now belongs; it must not be resurrected
   * as a named limit here, because nothing distinguishes the two legs of `maxCB`
   * from outside it. `globalDebt` went with the protocol-wide ceiling itself.
   */
  /* Against the contract's REAL limit, not the shaded one the Max offers. A
     typed amount between the two is legal and the simulate will take it; blocking
     it here would refuse borrows the contract allows. */
  const overLimit = !!limit && borrowWei > limit.maxBorrowCB;
  const limitSentence = !limit
    ? undefined
    : {
        ltv: `That is more than this much ${coin?.symbol ?? "collateral"} supports. The most it will take is ${formatAmount(limit.maxBorrowCB, cbDecimals)} ${BORROWED} — borrow less, or lock more if it is the price rather than the pool's depth that is binding.`,
        inventory: `The desk only holds ${formatAmount(limit.maxBorrowCB, cbDecimals)} ${BORROWED} to lend right now.`,
        positionCap: `One loan may owe at most ${formatAmount(limit.maxBorrowCB, cbDecimals)} ${BORROWED} — the ${market.data ? market.data.positionDebtCapBps / 100 : 20}% any single position may take of what the desk holds. Borrow less, or open a second position for the rest.`,
      }[bindingLimit(limit)]

  /**
   * The ruler moves whichever field is not pinned.
   *
   * LTV is a ratio, so dragging it can only change one side, and which side
   * depends on whether the visitor arrived saying "I am locking this much" or "I
   * want this much $CB". Whichever they typed into last is the one held.
   */
  /* A plain function, not a useCallback. The React Compiler is on for this repo
     and memoises this itself; a hand-written dependency array over values it
     already tracks makes it bail out of the whole component with "existing
     memoization could not be preserved", which is strictly worse than not
     writing one. */
  const setLtv = (next: number) => {
    if (!coin) return;
    if (pin === "lock") {
      setBorrow(exactAmount(borrowForLtv(lockWei, next, coin, cbDecimals, cbUnitWeth), cbDecimals));
      setBorrowTouched(true);
    } else {
      setLock(
        exactAmount(collateralForLtv(borrowWei, next, coin, cbDecimals, cbUnitWeth), coin.decimals)
      );
    }
  };

  // --- what stands between this form and a signature -----------------------

  const overBalance = balance !== undefined && lockWei > balance;
  const underMinimum = !!coin && lockWei > 0n && lockWei < coin.minCollateral;
  const overCap = ltv > UI_MAX_LTV;
  const enoughInventory = market.data ? borrowWei <= market.data.available : true;
  /* The concentration limit, checked separately from the inventory because the
     two are different refusals with different remedies: "the desk is dry" is
     waiting for a donation, and this one is borrowing less or opening a second
     position. The contract asks them in this order too. */
  const overPositionCap = market.data ? borrowWei > market.data.positionDebtCap : false;

  /**
   * Why this deposit cannot open anything, whatever is borrowed against it.
   *
   * Split from the amount-shaped refusals below because the levered open does
   * not use the borrow field at all — it sizes its own borrow from the multiple.
   * Folding the two together disabled the leverage buttons whenever the *plain*
   * form's amount was wrong. That path is hidden today (see `SHOW_LEVERAGE`) and
   * the split stays, because it is also the honest shape: these are the reasons
   * the DEPOSIT cannot open a loan, and they are worth saying before the visitor
   * has typed a borrow amount to be told about.
   *
   * ⚠️ THE ORDER MATTERS AND IT IS THE CONTRACT'S. Three of the reasons below
   * refuse EVERY amount including one wei — nothing is configured, the market is
   * moving too fast, the $CB pool has never been deep enough — so they come
   * first, ahead of anything about this particular deposit. Telling somebody
   * their amount is too large when no amount would work is how a screen sends
   * them to shrink a number for twenty minutes.
   */
  const depositBlocker = !market.data
    ? undefined
    : /* Nothing is configured, so the gate reverts `RiskParamsUnset` before it
         reads anything. First because it is the most total of the refusals, and
         it is not theoretical — it was the LIVE state of the PREVIOUS proxy for
         the whole time this site pointed at it. A fresh deployment fails closed
         until a manager calls `setRiskParams`, which is correct and is not a
         fault. This deployment is configured. */
      !market.data.configured
      ? `Not configured yet — its risk limits are unset, so the contract refuses every new loan until an admin sets them.`
      : market.data.paused
        ? "New borrowing is paused. Repaying and adding collateral still work."
        : /**
           * ⚠️ **THE CONTRACT'S OWN ANSWER, NOT THIS SCREEN'S RECONSTRUCTION OF
           * IT.** These two checks used to be mirrored here — recomputed from
           * `quoteTrailing` and a liquidity floor and compared against the
           * parameters — and the mirror has now been wrong twice over: the depth
           * check stopped being a floor and became a stability test, so the old
           * comparison would be blocking on a question the contract does not
           * ask, in a blocker's confident voice.
           *
           * `checkRisksView` runs the real checks in the real order and the
           * first failure it reports is the first one a borrow would hit. The
           * deviation figures below are still read from the oracle, but only to
           * put a NUMBER in the sentence — never to decide.
           *
           * Both are all-or-nothing: they refuse every position on the site
           * including one wei, so there is no amount for the form to offer and
           * no point drawing a ruler.
           */
          coin?.gate.kind === "liquidityUnstable"
          ? `The ${BORROWED} pool's depth is moving too fast to lend against — liquidity has arrived or left in the last few minutes. That is the market, not your amount, and it settles on its own.`
          : /* ⚠️ NOT THE SAME AS THE LINE ABOVE, AND NOT THE SAME AS `history`.
               The depth check cannot READ the pool at all — a V4 pool left open
               to outside liquidity has no depth history to compare windows
               against — so it fails closed. It does not settle on its own, no
               observation buffer needs growing, and waiting achieves nothing;
               prices carry on working while borrowing stops. Both neighbouring
               sentences would be confidently wrong about the cause and the
               cure, which is why this has its own `RiskGate` kind. */
            coin?.gate.kind === "depthUnreadable"
            ? `The ${BORROWED} pool is open to outside liquidity, so the contract cannot check how its depth has moved — and it will not lend without that. This one is on us to fix; nothing you change here will help.`
            : coin?.gate.kind === "marketUnstable"
            ? /* The call prices BOTH pools, so the refusal can be either one's
                 fault and the remedies differ — another coin fixes one and
                 nothing fixes the other. The deviation figures say which moved;
                 the coin's own pool is named first because that is the case a
                 visitor can act on. */
              coin.unstable
              ? `${coin.symbol} is moving too fast to lend against — a ${formatDeviation(coin.unstable.worstBps)} gap between its price windows, past the ${formatDeviation(coin.unstable.maxBps)} allowed. Try another coin.`
              : market.data.cbUnstable
                ? `${BORROWED} is moving too fast to lend against — a ${formatDeviation(market.data.cbUnstable.worstBps)} gap between its price windows, past the ${formatDeviation(market.data.cbUnstable.maxBps)} allowed. It clears when the price settles.`
                : `The price is moving too fast right now for the contract to lend against. Nothing is wrong with your amount — try again in a few minutes.`
            : /* A pool cannot serve the two-hour read at all. An OPERATOR
                 problem — grow the observation buffer and wait — and the one
                 thing that must never be described as something a trade fixes.
                 A span is not shortened by volume, and the last time this site
                 said otherwise somebody traded a pool three times for nothing. */
              coin?.gate.kind === "history"
              ? `One of the pools this loan prices against holds less than the two hours of history the contract averages over. An admin has to grow its buffer, and it then takes hours to fill — trading will not shorten it.`
              : coin?.gate.kind === "uninitialised"
                ? `One of the pools this loan prices against was never initialised, so the contract cannot price it.`
                : /* No $CB price means no ratio can be checked, so every borrow
                     reverts at simulation. Said here rather than left to the
                     visitor to discover by pressing the button — `loadMarket`
                     deliberately carries on with a zero so the rest of the page
                     still works. */
                  market.data.cbUnitWeth <= 0n
                  ? market.data.cbPriceGap === "history"
                    ? `${BORROWED} cannot be priced — its pool holds less than the two hours of history the contract averages over. An admin has to grow its buffer; trading will not. Repaying and closing still work.`
                    : `${BORROWED} cannot be priced, so no ratio can be checked and every new loan refuses. Repaying and closing still work.`
                  : coin && !coin.enabled
                    ? `${coin.symbol} is not being accepted for new loans at the moment.`
                    : coin && coin.unitWeth <= 0n
                      ? coin.priceGap === "history"
                        ? `${coin.symbol} cannot be priced — its pool holds less than the two hours of history the contract averages over. Another coin will work.`
                        : `${coin.symbol} cannot be priced by the contract right now, so it will not lend against it.`
                      : overBalance
                        ? `That is more ${coin?.symbol ?? ""} than this wallet holds.`
                        : underMinimum
                          ? `Below the ${formatAmount(coin!.minCollateral, coin!.decimals)} ${coin!.symbol} minimum this coin opens with.`
                          : undefined;

  /**
   * Why *this borrow amount* is wrong. Only the plain form is subject to these.
   *
   * ⚠️ `overLimit` is the one that cannot be computed on this side. It is check
   * 3, the executable liquidation coverage, and it asks what the collateral would
   * actually FETCH if the whole position were sold — fees on both hops and the
   * price impact of the size included. That is non-linear in the amount, so no
   * unit price scales to it and the ruler cannot draw it. The lens is asked
   * instead, and its answer is also what `maxBorrowWei` is built from, which is
   * why a Max here is a number the simulate accepts rather than one it refuses.
   */
  const amountBlocker = !market.data
    ? undefined
    : overCap
      ? `That works out at ${ltv.toFixed(1)}% — over the ${UI_MAX_LTV}% this page will let you reach.`
      : !enoughInventory
        ? `The desk only has ${formatAmount(market.data.available, cbDecimals)} ${BORROWED} left to lend.`
        : overPositionCap
          ? `One loan may only owe ${market.data.positionDebtCapBps / 100}% of what the desk holds — ${formatAmount(market.data.positionDebtCap, cbDecimals)} ${BORROWED} right now. Borrow less, or open a second position for the rest.`
          : overLimit
            ? limitSentence
            : undefined;

  const blocker = depositBlocker ?? amountBlocker;

  const ready = !!coin && lockWei > 0n && borrowWei > 0n && !blocker;

  const submit = async () => {
    if (!LIVE || !wallet.walletClient || !wallet.account || !coin || !ready) return;
    const client = wallet.walletClient;
    const account = wallet.account;

    const steps: Step[] = [
      ...(await approvalStep(client, account, coin.address, coin.symbol, lockWei)),
      {
        label: "Opening the loan",
        run: async () => {
          const { request } = await publicClient.simulateContract({
            account,
            address: DEPLOYMENT.lending,
            abi: lendingAbi,
            functionName: "openPosition",
            args: [coin.address, lockWei, borrowWei],
          });
          return client.writeContract(request);
        },
        /* The cap is measured against the inventory at the block this lands in,
           and the figures above came from a poll up to 30 seconds old — so the
           form can be inside the limit and the simulate still refuse. When it
           does, this reports the contract's own two numbers rather than the
           page's stale ones. */
        describe: (e) => describeBorrowError(e, cbDecimals, BORROWED),
      },
    ];

    if (await tx.send(steps)) {
      setLock("");
      setBorrow("");
      setBorrowTouched(false);
      market.refresh();
      positions.refresh();
    }
  };

  /* The arming sequence, in order: not live, still reading, connect, wrong
     network, go. Every branch is reachable again now that `LIVE` is true and
     there are connectors behind `wallet.connect`. */
  const cta = !LIVE
    ? { label: "Not live yet", onClick: undefined, disabled: true }
    : !wallet.ready || market.loading
      ? { label: "Reading the chain…", onClick: undefined, disabled: true }
      : !wallet.account
        ? { label: "Connect wallet", onClick: wallet.connect, disabled: wallet.connecting }
        : wallet.wrongNetwork
          ? { label: "Switch to Robinhood Chain", onClick: wallet.switchNetwork, disabled: false }
          : { label: `Approve & borrow`, onClick: () => void submit(), disabled: !ready };

  // Copies the public token address, once there is one. Null until launch, so
  // the chip shows "coming soon" and this never runs before then.
  const copyContract = async () => {
    if (!TOKEN_ADDRESS) return;
    try {
      await navigator.clipboard.writeText(TOKEN_ADDRESS);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // A refused clipboard is not worth an error box.
    }
  };

  /**
   * Puts $CB in the wallet's own token list — EIP-747 `wallet_watchAsset`, the
   * only way that happens without the visitor pasting an address in by hand.
   *
   * The symbol and decimals are read off `TOKEN_ADDRESS` itself rather than
   * taken from `market`. `market` describes `DEPLOYMENT.cb`, the token the
   * lending contract lends, and `links.ts` keeps those two addresses
   * deliberately apart so that a disagreement between them is visible. Labelling
   * one token with the other's symbol is precisely the drift that separation
   * exists to catch — the wallet would then show the right address under the
   * wrong name, which is the one place a wrong name is never questioned again.
   *
   * There is no `image`. The site's only square artwork is `src/app/icon.png`,
   * which Next serves under a build-hashed path that a literal URL here cannot
   * follow; some wallets reject the whole request when the image 404s, and a
   * missing logo costs nothing.
   *
   * The chain matters. A wallet on Ethereum asked to watch this address adds a
   * token that does not exist there, so a wrong network sends the visitor
   * through the switch first — the same order the borrow button uses.
   *
   * Unlike the clipboard above, a failure here is shown. Not every wallet
   * implements the method (WalletConnect sessions frequently do not), and
   * somebody who taps a button that does nothing simply taps it again.
   */
  const addToWallet = async () => {
    if (!TOKEN_ADDRESS) return;
    const token = TOKEN_ADDRESS as Address;

    if (!wallet.account) return wallet.connect();
    if (wallet.wrongNetwork) return wallet.switchNetwork();
    if (!wallet.walletClient || watch === "adding") return;

    setWatch("adding");
    try {
      const [symbol, decimals] = await Promise.all([
        publicClient.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
        publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
      ]);
      await wallet.walletClient.watchAsset({
        type: "ERC20",
        options: { address: token, symbol, decimals: Number(decimals) },
      });
      setWatch("added");
    } catch (e) {
      // `describeError` returns nothing for a refusal, here as everywhere: the
      // visitor closing the prompt is a decision, not a fault to report back.
      setWatch(describeError(e) ? "failed" : "idle");
    }
    window.setTimeout(() => setWatch("idle"), 2400);
  };

  const openCount = positions.data?.length ?? 0;

  return (
    <section className={`stage ${t.tokens} ${s.stage}`} data-p1-theme={theme} ref={ref}>
      {/* ---------------- top bar ----------------
          One line, three zones: identity and navigation left, the call to action
          centred, the connection right. The chain and the wallet belong together
          and belong at the far end — they are the state of the session, not a
          part of the navigation, and they used to sit on a second row where they
          read as a heading for the page rather than as status. */}
      <div className="top" data-ent="fade" data-ent-delay="0">
        <div className={s.bar}>
          <div className={s.barLeft}>
            <span className={s.mark}>{BORROWED}</span>

            <div className={s.tabs} role="tablist" aria-label="Borrow or positions">
              {(["borrow", "positions"] as const).map((id) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  className={s.tab}
                  onClick={() => {
                    setTab(id);
                    setPicking(false);
                  }}
                >
                  {id === "borrow" ? "Borrow" : "Positions"}
                  {id === "positions" && openCount > 0 ? <span className={s.pip}>{openCount}</span> : null}
                </button>
              ))}
            </div>
          </div>

          {/* A card-coloured pill on the ground, so it reads as a button without
              competing with the primary action or the active tab. */}
          <a
            className={s.buy}
            href={BUY_URL}
            onClick={(e) => {
              if (isLive(BUY_URL)) return;
              e.preventDefault();
              setSoon(true);
              window.setTimeout(() => setSoon(false), 1800);
            }}
            {...externalLinkProps(BUY_URL)}
          >
            {soon ? "soon." : `Buy ${BORROWED}`}
          </a>

          <div className={s.barRight}>
            <span className={s.chip} data-bad={wallet.wrongNetwork || undefined}>
              <span className={s.dot} aria-hidden="true" />
              Robinhood Chain
            </span>

            {/* Connect lives here as well as on the card. The card's button is
                the end of a form somebody has already started filling in; this
                one is for the visitor who lands on the page and wants to attach a
                wallet before deciding anything. Hidden once connected, where the
                address and the disconnect take its place — the two are the same
                slot in two states, not two controls.

                Nothing renders while `ready` is false: that would be a stored
                session being restored, and offering Connect to somebody who is
                about to appear as connected reads as having been logged out.

                This is the one control that opens the connect panel on every
                surface. It is not hidden at any width — `.connect` is a top-level
                rule with no media query — which matters now that the phone has no
                deep-link buttons of its own to fall back on. */}
            {wallet.ready && wallet.hasProvider && !wallet.account ? (
              <button
                type="button"
                className={s.connect}
                onClick={wallet.connect}
                disabled={wallet.connecting}
              >
                {wallet.connecting ? "Connecting…" : "Connect"}
              </button>
            ) : null}

            {shortAccount ? <span className={s.addr}>{shortAccount}</span> : null}

            {/* Only when there is something to disconnect. A permanently visible
                log-out next to an empty address is a control for a state the
                visitor is not in.

                The wording is careful: this ends the session between the site and
                the wallet, and the connection is forgotten so a reload does not
                silently reattach — but the wallet may still list this site among
                the ones it has permitted, and that is the wallet's to revoke, not
                ours. Saying "log out" without that caveat is a claim the next
                page load can contradict. */}
            {wallet.account ? (
              <button
                type="button"
                className={s.iconBtn}
                onClick={wallet.disconnect}
                aria-label="Disconnect this wallet"
                title="Disconnect. Your wallet may still list this site as permitted — revoke that in the wallet."
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor">
                  <path
                    d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M10 17l5-5-5-5M15 12H3"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            ) : null}

            <button
              type="button"
              className={s.iconBtn}
              onClick={() => setTheme((v) => (v === "light" ? "dark" : "light"))}
              aria-label={theme === "light" ? "Switch to dark" : "Switch to light"}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor">
                {theme === "light" ? (
                  <path
                    d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z"
                    strokeWidth="2"
                    strokeLinejoin="round"
                  />
                ) : (
                  <>
                    <circle cx="12" cy="12" r="4.2" strokeWidth="2" />
                    <path
                      d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"
                      strokeWidth="2"
                      strokeLinecap="round"
                    />
                  </>
                )}
              </svg>
            </button>
          </div>
        </div>
      </div>

      {/* ---------------- the deal ---------------- */}
      <div className={`middle ${s.middle}`} data-ent="up" data-ent-delay="240">
        {/* The sheet is a table and wants room; the borrow card is a column and
            does not. One container, two widths. */}
        <div className={s.deal} data-wide={tab === "positions" || undefined}>
          {tab === "borrow" ? (
            <>
              <div className={s.pitch}>
                <h1 className={s.h1}>
                  Lock memes.
                  <br />
                  Borrow <em>{BORROWED}</em>.
                </h1>
                {/* True of this contract, which says so in its own header:
                    "There is no interest and no fees." */}
                <p className={s.terms}>0% interest · no fees</p>
              </div>

              <div className={s.card}>
                {/* --- lock --- */}
                <div className={s.field}>
                  <div className={s.fieldTop}>
                    <label className={s.lbl} htmlFor={lockId}>
                      Lock
                      {balance !== undefined && balance > 0n ? <em> · held</em> : null}
                    </label>
                    <span className={s.sp} />
                    {/* Buy the coin this field is asking for, in one click.
                        Beside the picker rather than in the row below, because
                        what it buys is whatever the picker currently says — and
                        the row below belongs to the balance, which is exactly
                        what somebody following this link does not have. Only the
                        arrow marks it as leaving; the word is "Buy" and not "Buy
                        CASHCAT" so a long ticker cannot push the picker off a
                        narrow card, and the accessible name carries the symbol
                        for anyone who cannot see the two sit together. */}
                    {coin ? (
                      <a
                        className={s.buyToken}
                        href={collateralBuyUrl(coin.address)}
                        aria-label={`Buy ${coin.symbol}`}
                        title={`Buy ${coin.symbol} on Uniswap`}
                        {...externalLinkProps(collateralBuyUrl(coin.address))}
                      >
                        Buy
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                          <path
                            d="M8.5 15.5 15.5 8.5M9.8 8.5h5.7v5.7"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.4"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </a>
                    ) : null}
                    <button
                      type="button"
                      className={s.tokenBtn}
                      onClick={() => setPicking(true)}
                      disabled={collateral.length === 0}
                    >
                      {coin?.symbol ?? "—"}
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path
                          d="M7 10l5 5 5-5"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.4"
                          strokeLinecap="round"
                        />
                      </svg>
                    </button>
                  </div>

                  <div className={s.entry}>
                    <input
                      id={lockId}
                      /* text + inputmode, not type="number": a number input drops
                         the caret to the end on every reformat and refuses a
                         lone dot. */
                      type="text"
                      inputMode="decimal"
                      placeholder="0"
                      value={lock}
                      onChange={(e) => {
                        setLock(e.target.value.replace(/[^0-9.,]/g, ""));
                        setPin("lock");
                      }}
                    />
                  </div>

                  <div className={s.under}>
                    <span>
                      {coin ? formatWeth(valueInWeth(lockWei, coin.decimals, coin.unitWeth)) : "—"}
                    </span>
                    <span className={s.sp} />
                    {balance !== undefined && balance > 0n && coin ? (
                      <div className={s.pcts}>
                        {[25, 50, 75, 100].map((p) => (
                          <button
                            key={p}
                            type="button"
                            className={s.pct}
                            onClick={() => {
                              setLock(exactAmount((balance * BigInt(p)) / 100n, coin.decimals));
                              setPin("lock");
                            }}
                          >
                            {p === 100 ? "Max" : `${p}%`}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>

                <div className={s.arrow} aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor">
                    <path d="M12 5v14M6 13l6 6 6-6" strokeWidth="2.2" strokeLinecap="round" />
                  </svg>
                </div>

                {/* --- borrow --- */}
                <div className={s.field}>
                  <div className={s.fieldTop}>
                    <label className={s.lbl} htmlFor={borrowId}>
                      Borrow
                    </label>
                    <span className={s.sp} />
                    <span className={s.tokenStatic}>{BORROWED}</span>
                  </div>

                  <div className={s.entry}>
                    <input
                      id={borrowId}
                      type="text"
                      inputMode="decimal"
                      placeholder="0"
                      value={borrowValue}
                      onChange={(e) => {
                        setBorrow(e.target.value.replace(/[^0-9.,]/g, ""));
                        setBorrowTouched(true);
                        setPin("borrow");
                      }}
                    />
                  </div>

                  <div className={s.under}>
                    <span>{formatWeth(valueInWeth(borrowWei, cbDecimals, cbUnitWeth))}</span>
                    <span className={s.sp} />
                    {/* Not offered while the lens is still answering. The figure
                        underneath it in that moment is the check-1 fallback,
                        which knows nothing about how much the collateral would
                        actually fetch on the way out — so it can be well above
                        what the contract will take, and a Max that fills the
                        field with a number the simulate then refuses is worse
                        than a Max that waits half a second. */}
                    {limitLoading ? (
                      <span className={s.pct} aria-live="polite">
                        Sizing…
                      </span>
                    ) : maxBorrowWei > 0n ? (
                      <button
                        type="button"
                        className={s.pct}
                        onClick={() => {
                          setBorrow(exactAmount(maxBorrowWei, cbDecimals));
                          setBorrowTouched(true);
                          setPin("borrow");
                        }}
                      >
                        Max {formatAmount(maxBorrowWei, cbDecimals)} {BORROWED}
                      </button>
                    ) : null}
                  </div>
                </div>

                <Ruler ltv={ltv} onChange={setLtv} interactive label="How much to borrow" />

                <dl className={s.readout}>
                  <div className={s.rd}>
                    <dt>Loan to value</dt>
                    <dd data-tone={tone}>{ltv.toFixed(1)}%</dd>
                  </div>
                  <div className={s.rd}>
                    <dt>Repay</dt>
                    <dd>
                      {formatAmount(borrowWei, cbDecimals)} {BORROWED}
                    </dd>
                  </div>
                </dl>

                {/* The sentence this screen exists for. 72% sounds clear of 90
                    and is not: it means a 20% dip takes everything. */}
                <p className={s.note} data-tone={ltv > 0 ? tone : "calm"}>
                  <b>{ltv > 0 ? riskLabel(risk) : "No loan yet"}</b>
                  {ltv > 0 ? (
                    <>
                      {" · a "}
                      {drop.toFixed(0)}% fall in {coin?.symbol ?? "the coin"} liquidates you, and{" "}
                      <button type="button" className={s.link} onClick={() => setExplaining(true)}>
                        you keep nothing
                      </button>
                      .
                    </>
                  ) : (
                    <> · lock a coin, then say how much {BORROWED} you want.</>
                  )}
                </p>

                {market.error ? <p className={s.problem}>{market.error}</p> : null}
                {blocker ? <p className={s.problem}>{blocker}</p> : null}

                {/* One CTA on every surface now. The phone used to get deep-link
                    wallet buttons here instead, because the modal could not
                    connect there; with no wallet integration at all there is no
                    longer a surface that needs its own answer. */}
                <button
                  type="button"
                  className={`${s.btn} ${s.primary}`}
                  onClick={cta.onClick}
                  disabled={cta.disabled}
                >
                  {cta.label}
                </button>

                {/* The levered way to open the same loan, under the plain one and
                    never in front of it. These are entry points into the slider
                    in the sheet, not the settings themselves — the contract takes
                    any multiple between its own bounds, so the sheet opens on
                    whichever of these was pressed and the visitor moves it from
                    there. Each is a *forecast*, so the arithmetic is shown before
                    anything is signed.

                    Shown with the form empty, disabled rather than absent. It
                    used to appear only once an amount had been typed, on the
                    grounds that "3x" of nothing is not an offer — true, but it
                    also meant leverage existed only for people who already knew
                    to look for it, since nothing on the opening screen hinted
                    that it was there. Disabled says both things at once: this
                    exists, and it needs an amount first. */}
                {SHOW_LEVERAGE && LIVE && coin ? (
                  <div className={s.levRow}>
                    <span className={s.levLbl}>or open levered</span>
                    {LEVERAGE_PRESETS.map((multiple) => (
                      <button
                        key={multiple}
                        type="button"
                        className={s.lev}
                        /* Not `!ready`: that is the plain form's readiness, and
                           a borrow amount this path never sends. What stops a
                           levered open is the deposit — see `depositBlocker` —
                           or there being no deposit yet, which is now a disabled
                           button rather than an absent row. */
                        disabled={!!depositBlocker || lockWei <= 0n}
                        onClick={() => setLevering(multiple)}
                      >
                        {multiple}x
                      </button>
                    ))}
                  </div>
                ) : null}

                <TxStatus state={tx.state} onDismiss={tx.reset} />
              </div>
            </>
          ) : (
            <Positions
              market={market.data}
              wallet={wallet}
              positions={positions.data}
              loading={positions.loading}
              error={positions.error}
              theme={theme}
              onChanged={() => {
                positions.refresh();
                market.refresh();
              }}
              onBorrowAgain={() => setTab("borrow")}
            />
          )}
        </div>
      </div>

      {/* ---------------- foot ---------------- */}
      <div className="bottom">
        <div className={s.foot}>
          <button type="button" className={s.footLink} onClick={() => setExplaining(true)}>
            Liquidation
          </button>
          {/* The public token address, from TOKEN_ADDRESS in lib/links.ts — the
              same constant "Buy $CB" is built from, so the address somebody
              copies here and the token the swap opens on cannot drift apart.
              Setting it back to null returns this to "coming soon" and cannot be
              copied, with no other change. */}
          <span className={s.addrRow}>
            {TOKEN_ADDRESS ? (
              <>
                <button
                  type="button"
                  className={s.footLink}
                  onClick={copyContract}
                  aria-label="Copy the contract address"
                >
                  {copied ? "Copied ✓" : `${short(TOKEN_ADDRESS)} · copy`}
                </button>
                <span className={s.addrDot} aria-hidden="true">
                  ·
                </span>
                {/* Sits beside the address on purpose: copying it and handing it
                    to the wallet are the same errand, and the second is the one
                    that ends with $CB visible in the wallet rather than on the
                    clipboard. Both are behind the same TOKEN_ADDRESS check, so
                    setting that back to null still takes the whole row off. */}
                <button
                  type="button"
                  className={s.footLink}
                  onClick={() => void addToWallet()}
                  aria-label="Add the $CB token to your wallet"
                >
                  {watch === "adding"
                    ? "adding…"
                    : watch === "added"
                      ? "added ✓"
                      : watch === "failed"
                        ? "wallet can't add it"
                        : "add to wallet"}
                </button>
              </>
            ) : (
              <span className={s.addrSoon}>Contract · coming soon</span>
            )}
          </span>
        </div>
        <div className="cue">
          <span>Scroll ↓</span>
        </div>
      </div>

      {/* ---------------- popups ---------------- */}

      {/* Same panel on a desktop and a phone. The split that used to be here —
          modal on one, deep-link buttons on the other — is what let the two
          drift apart, so there is deliberately no surface check in front of it. */}
      <ConnectPanel theme={theme} open={wallet.panelOpen} onClose={wallet.closeConnect} />

      {/* Opening levered. Given the same lock and borrow amounts the form holds,
          so the loan it opens is the one on screen and the leverage is what
          happens after — not a second, differently-sized loan the visitor never
          reviewed. Unmounted when closed rather than hidden, so its own tx state
          does not survive into the next time it opens. */}
      <LoopSetup
        /* `SHOW_LEVERAGE` again rather than only on the row above: `levering` is
           set by that row and by nothing else today, but a sheet that can open
           is a sheet that will, and the whole point of hiding rather than
           deleting is that the two halves must not drift into disagreement. */
        open={SHOW_LEVERAGE && levering !== undefined}
        theme={theme}
        wallet={wallet}
        coin={coin}
        market={market.data}
        lockWei={lockWei}
        lockLabel={lockLabelOf(lockWei, coin)}
        targetMultiple={levering ?? 2}
        onClose={() => setLevering(undefined)}
        onDone={() => {
          setLevering(undefined);
          setLock("");
          setBorrow("");
          setBorrowTouched(false);
          market.refresh();
          positions.refresh();
          setTab("positions");
        }}
      />

      <Modal theme={theme} open={picking} onClose={() => setPicking(false)} title="Choose collateral">
        {/* Every row here is a token `collateralTokens()` returned. The roster in
            `protocol/tokens.ts` no longer contributes rows of its own — it is
            consulted for the running order, the display name and the colour, all
            of which a token contract cannot answer, and nothing else.

            That is the difference between a list that is read and a list that is
            merely checked against one: a coin the admin whitelists appears here
            without this page changing, and a coin the design knows about but the
            contract has never heard of does not appear at all. */}
        {market.loading && collateral.length === 0 ? (
          <p className={s.mnote}>Reading the collateral list from the contract…</p>
        ) : collateral.length === 0 ? (
          <p className={s.mnote}>
            The contract is not accepting any collateral yet. Nothing can be borrowed against until
            an admin whitelists a coin — when one is, it appears here on its own.
          </p>
        ) : (
          <ul className={s.tokens}>
            {collateral.map((c) => (
              <li key={c.address}>
                <button
                  type="button"
                  className={s.tok}
                  /* Listed but not selectable when the contract has closed it to
                     new loans. It still has to be visible: repaying and adding
                     collateral against a disabled coin must stay reachable. */
                  disabled={!c.enabled}
                  aria-current={c.address === coin?.address || undefined}
                  onClick={() => {
                    setChosen(c.address);
                    setPicking(false);
                  }}
                >
                  <span className={s.dotBig} style={{ background: c.bg, color: c.on }}>
                    {c.symbol.slice(0, 1)}
                  </span>
                  <span className={s.tokName}>
                    <b>{c.symbol}</b>
                    <small>{c.enabled ? c.name : `${c.name} — closed to new loans`}</small>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className={s.mnote}>
          Robinhood Chain memecoins, read from the contract. The list changes when the contract does,
          without this page changing.
        </p>
      </Modal>

      <Modal
        theme={theme}
        open={explaining}
        onClose={() => setExplaining(false)}
        title="How liquidation works"
      >
        <dl className={s.terms2}>
          <div>
            <dt>You may borrow up to</dt>
            <dd>{MAX_LTV}% of what you lock</dd>
          </div>
          <div>
            <dt>You are liquidated at</dt>
            <dd data-tone="danger">{LIQ_LTV}%</dd>
          </div>
          <div>
            <dt>How much is sold</dt>
            <dd data-tone="danger">All of it</dd>
          </div>
        </dl>
        <p className={s.mnote}>
          This is harsher than most lending. There is no partial liquidation and no grace: once the
          ratio touches {LIQ_LTV}%, the whole position is sold to clear the debt, and whatever it
          fetches above the debt goes to the keeper who cleared it, not to you. Adding collateral or
          repaying is allowed at any time, including past the {MAX_LTV}% limit — those two only ever
          improve your position, so they are never blocked.
        </p>
      </Modal>
    </section>
  );
}

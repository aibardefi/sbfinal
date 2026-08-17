"use client";

import { useMemo, useState } from "react";
import { parseEther } from "viem";
import { pumpAbi } from "@/lib/abi";
import { DEPLOYMENT, publicClient } from "@/lib/chain";
import { formatEth, toLeverageBps, usePool } from "@/lib/pump";
import { useTx } from "@/lib/tx";
import { useWallet } from "@/lib/wallet";
import { LeverageSlider } from "./LeverageSlider";
import { Modal } from "./Modal";
import { TxStatus } from "./TxStatus";
import s from "./LaunchModal.module.css";

/**
 * Launching, in two steps.
 *
 * Two rather than one because the questions are of different kinds: the first
 * screen is what the token *is* and can be filled in without a wallet, the
 * second is what it costs and what it borrows. Putting the leverage slider next
 * to the ticker field made the money look like metadata.
 *
 * What the form does NOT ask for is most of a launch. Supply, decimals, the
 * token factory, the liquidity strategy, the fee tier, the tick spacing and the
 * opening price are all fixed inside CBPump with no setter, so there is nothing
 * here to get wrong. What is left is what a launch actually varies.
 *
 * The button is armed by simulation, not by arithmetic. The "borrows about"
 * line is an estimate and says about: the levered buy is exact-output over a
 * curve this very transaction moves, so what it really costs is a price, and
 * the only thing that knows the price is the pool.
 */
export function LaunchModal({
  open,
  onClose,
  onLaunched,
}: {
  open: boolean;
  onClose: () => void;
  onLaunched: () => void;
}) {
  const wallet = useWallet();
  const { data: pool } = usePool();
  const { state, send, reset } = useTx();

  const [step, setStep] = useState<1 | 2>(1);
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [imageURI, setImageURI] = useState("");
  const [x, setX] = useState("");
  const [telegram, setTelegram] = useState("");
  const [ethIn, setEthIn] = useState("0.0126");
  const [multiple, setMultiple] = useState(5);

  const min = pool ? Number(pool.minLeverageBps) / 10_000 : 1.01;
  const max = pool ? Number(pool.maxLeverageBps) / 10_000 : 30;

  const value = useMemo(() => {
    const trimmed = ethIn.trim();
    if (!trimmed) return undefined;
    try {
      const wei = parseEther(trimmed);
      return wei > 0n ? wei : undefined;
    } catch {
      return undefined;
    }
  }, [ethIn]);

  const needed = value ? (value * BigInt(Math.round((multiple - 1) * 10_000))) / 10_000n : 0n;
  const thin = Boolean(pool && value && pool.liquidity < needed);
  const busy = state.phase === "signing" || state.phase === "pending";

  const ready = Boolean(name.trim() && symbol.trim());

  const blocker = !wallet.ready
    ? "Reading the chain…"
    : !wallet.account
      ? "Connect a wallet"
      : wallet.wrongNetwork
        ? "Switch to Robinhood Chain"
        : !value
          ? "Enter an amount"
          : undefined;

  function reallyClose() {
    onClose();
    reset();
    setStep(1);
  }

  async function launch() {
    const account = wallet.account;
    const client = wallet.walletClient;
    if (!account || !client || !value || !pool) return;

    // The shape observed in every real launch: a JSON blob with the two links
    // and a version. Empty strings rather than missing keys, because that is
    // what the launches already on chain carry.
    const socials = JSON.stringify({ telegram: telegram.trim(), v: 1, x: x.trim() });
    const leverageBps = toLeverageBps(multiple, pool.minLeverageBps, pool.maxLeverageBps);

    const ok = await send([
      {
        label: `Launching ${symbol.trim().toUpperCase()}`,
        run: async () => {
          const { request } = await publicClient.simulateContract({
            account,
            address: DEPLOYMENT.pump,
            abi: pumpAbi,
            functionName: "launchAndOpenPosition",
            args: [
              {
                name: name.trim(),
                symbol: symbol.trim().toUpperCase(),
                description: description.trim(),
                imageURI: imageURI.trim(),
                socials,
              },
              leverageBps,
            ],
            value,
          });
          return client.writeContract(request);
        },
      },
    ]);

    if (ok) {
      onLaunched();
      reallyClose();
    }
  }

  return (
    <Modal
      open={open}
      onClose={reallyClose}
      theme="dark"
      title={step === 1 ? "Launch your token" : "Boost the first buy"}
    >
      {step === 1 ? (
        <>
          <p className={s.lede}>
            Fixed supply of 1,000,000,000. The whole of it goes into a Uniswap pool and the LP is locked
            forever. The pool&apos;s trading fees are claimed by you.
          </p>

          <div className={s.art}>
            <div className={s.thumb}>
              {imageURI.trim() ? (
                /* Plain <img>: static export, no optimiser, and the host is
                   whatever the creator typed. */
                // eslint-disable-next-line @next/next/no-img-element
                <img className={s.thumbImg} src={imageURI.trim()} alt="" referrerPolicy="no-referrer" />
              ) : (
                <span className={s.thumbMark} aria-hidden="true">
                  ▣
                </span>
              )}
            </div>
            <div className={s.artField}>
              <label className="label" htmlFor="cb-image">
                Token image URL
              </label>
              <input
                id="cb-image"
                className="input"
                value={imageURI}
                placeholder="https://…"
                onChange={(e) => setImageURI(e.target.value)}
              />
              <p className={s.hint}>Stored with the token. It cannot be changed later.</p>
            </div>
          </div>

          <div className={s.pair}>
            <div className={s.half}>
              <label className="label" htmlFor="cb-name">
                Token name
              </label>
              <input
                id="cb-name"
                className="input"
                value={name}
                maxLength={64}
                placeholder="Untitled token"
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className={s.half}>
              <label className="label" htmlFor="cb-symbol">
                Ticker
              </label>
              <input
                id="cb-symbol"
                className="input"
                value={symbol}
                maxLength={16}
                placeholder="$TICKER"
                onChange={(e) => setSymbol(e.target.value)}
              />
            </div>
          </div>

          <div className={s.field}>
            <label className="label" htmlFor="cb-desc">
              Description
            </label>
            <textarea
              id="cb-desc"
              className="textarea"
              value={description}
              maxLength={500}
              placeholder="Briefly describe your token"
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div className={s.pair}>
            <div className={s.half}>
              <label className="label" htmlFor="cb-x">
                X
              </label>
              <input
                id="cb-x"
                className="input"
                value={x}
                placeholder="https://x.com/…"
                onChange={(e) => setX(e.target.value)}
              />
            </div>
            <div className={s.half}>
              <label className="label" htmlFor="cb-tg">
                Telegram
              </label>
              <input
                id="cb-tg"
                className="input"
                value={telegram}
                placeholder="https://t.me/…"
                onChange={(e) => setTelegram(e.target.value)}
              />
            </div>
          </div>

          <button
            type="button"
            className="btn btn-primary btn-block"
            disabled={!ready}
            onClick={() => setStep(2)}
          >
            {ready ? "Next" : "Name and ticker, please"}
          </button>
        </>
      ) : (
        <>
          <div className={s.summary}>
            <div className={s.thumbSmall}>
              {imageURI.trim() ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img className={s.thumbImg} src={imageURI.trim()} alt="" referrerPolicy="no-referrer" />
              ) : (
                <span className={s.thumbMark} aria-hidden="true">
                  ▣
                </span>
              )}
            </div>
            <div>
              <div className={s.summaryName}>{name.trim() || "Untitled token"}</div>
              <div className={s.summaryTicker}>{symbol.trim().toUpperCase()}</div>
            </div>
            <button type="button" className={`btn btn-small ${s.edit}`} onClick={() => setStep(1)}>
              Edit
            </button>
          </div>

          <div className={s.field}>
            <label className="label" htmlFor="cb-eth">
              Your first buy, in ETH
            </label>
            <input
              id="cb-eth"
              className="input"
              inputMode="decimal"
              value={ethIn}
              onChange={(e) => setEthIn(e.target.value)}
            />
            <p className={s.hint}>All of it is spent on tokens. None of it becomes a deposit in the pool.</p>
          </div>

          <div className={s.field}>
            <LeverageSlider
              value={multiple}
              min={min}
              max={max}
              step={0.05}
              presets={[2, 5, 10, 20]}
              tone={thin ? "danger" : "safe"}
              caption={value ? `borrows about ${formatEth(needed)} ETH` : "borrows from the pool"}
              disabled={busy}
              onChange={setMultiple}
            />
          </div>

          <div className={s.poolLine}>
            <span className="muted small">Pool available</span>
            <span className="num">{pool ? `${formatEth(pool.liquidity)} ETH` : "…"}</span>
          </div>

          {thin && (
            <p className={`${s.hint} bad`}>
              More than the pool can lend right now, so the launch would revert. Lower the multiple, or wait for
              a position to close.
            </p>
          )}

          <p className={s.terms}>
            Closing sells only as much of the bag as it takes to repay the pool exactly; everything left is
            yours. Both trading fees and the price impact come out of your own bag in tokens. No oracle, no
            margin call, no liquidation — and no deadline, so nothing forces the close.
          </p>

          <button
            type="button"
            className="btn btn-primary btn-block"
            disabled={Boolean(blocker) || busy}
            onClick={launch}
          >
            {busy ? "Working…" : (blocker ?? `Launch at ${multiple.toFixed(2)}x`)}
          </button>

          <TxStatus state={state} onDismiss={reset} />
        </>
      )}
    </Modal>
  );
}

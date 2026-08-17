"use client";

import { useMemo, useState } from "react";
import { parseEther } from "viem";
import { pumpAbi } from "@/lib/abi";
import { DEPLOYMENT, publicClient } from "@/lib/chain";
import { formatEth, toLeverageBps, usePool } from "@/lib/pump";
import { useTx } from "@/lib/tx";
import { useWallet } from "@/lib/wallet";
import { LeverageSlider } from "./LeverageSlider";
import { TxStatus } from "./TxStatus";
import s from "./BoostPanel.module.css";

/**
 * The launch form: one transaction that creates a token, pools and locks its
 * whole supply, spends the attached ETH on the first buy, and levers that buy
 * with the pool's ETH into a position the creator owns.
 *
 * What the form does NOT ask for is most of a launch. Supply, decimals, the
 * factory, the strategy, the fee tier, the tick spacing and the opening price
 * are all fixed inside CBPump with no setter — so there is nothing here to get
 * wrong, and the fields left are the ones a launch actually varies.
 *
 * The button is armed by simulation, not by arithmetic. The liquidity line
 * below is an estimate and says so: the levered buy is exact-output, so what it
 * really costs is a price, and the only thing that knows the price is the pool.
 */
export function BoostPanel({ onLaunched }: { onLaunched: () => void }) {
  const wallet = useWallet();
  const { data: pool } = usePool();
  const { state, send, reset } = useTx();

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

  /* What the levered leg will roughly cost the pool. Roughly is the honest word:
     the buy is exact-output over a curve this very transaction moves, so the
     real figure is a price and comes back from the simulation. This is here to
     stop somebody asking for 30x against an empty pool and reading a raw
     revert. */
  const needed = value ? (value * BigInt(Math.round((multiple - 1) * 10_000))) / 10_000n : 0n;
  const thin = Boolean(pool && value && pool.liquidity < needed);

  const blocker = !wallet.ready
    ? "Reading the chain…"
    : !wallet.account
      ? "Connect a wallet"
      : wallet.wrongNetwork
        ? "Switch to Robinhood Chain"
        : !name.trim() || !symbol.trim()
          ? "Name and ticker, please"
          : !value
            ? "How much ETH goes into the first buy?"
            : undefined;

  const busy = state.phase === "signing" || state.phase === "pending";

  async function launch() {
    const account = wallet.account;
    const client = wallet.walletClient;
    if (!account || !client || !value || !pool) return;

    // The shape observed in every real launch: a JSON blob with the two links
    // and a version. Empty strings rather than missing keys, because that is
    // what the launches on chain carry.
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

    if (ok) onLaunched();
  }

  return (
    <div className="card">
      <h2 className={s.title}>Launch a meme, levered</h2>
      <p className={s.lede}>
        One transaction: the token is created, its whole supply goes into a Uniswap pool and the LP is locked,
        your ETH makes the first buy, and the pool&apos;s ETH buys more of it alongside you. The bag is one
        position, and it is yours.
      </p>

      <div className={s.grid}>
        <div className={s.half}>
          <label className="label" htmlFor="cb-name">
            Name
          </label>
          <input
            id="cb-name"
            className="input"
            value={name}
            maxLength={64}
            placeholder="Capybara Boost"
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
            placeholder="CAPY"
            onChange={(e) => setSymbol(e.target.value)}
          />
        </div>
      </div>

      <div className={s.field}>
        <label className="label" htmlFor="cb-desc">
          What is it
        </label>
        <textarea
          id="cb-desc"
          className="textarea"
          value={description}
          maxLength={500}
          placeholder="Two lines is plenty."
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>

      <div className={s.field}>
        <label className="label" htmlFor="cb-image">
          Image URL
        </label>
        <input
          id="cb-image"
          className="input"
          value={imageURI}
          placeholder="https://…"
          onChange={(e) => setImageURI(e.target.value)}
        />
        <p className={s.hint}>
          Whatever you put here is what the feed shows. It is stored with the token and cannot be changed later.
        </p>
      </div>

      <div className={s.grid}>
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

      <hr className={s.rule} />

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

      <div className={s.pool}>
        <span className="muted small">Pool available</span>
        <span className="num">{pool ? `${formatEth(pool.liquidity)} ETH` : "…"}</span>
      </div>

      {thin && (
        <p className={`${s.hint} bad`}>
          That is more than the pool can lend right now, so the launch would revert. Lower the multiple, or wait
          for a position to close.
        </p>
      )}

      <p className={s.terms}>
        Closing sells only as much of the bag as it takes to repay the pool exactly; everything left is yours.
        Both trading fees and the price impact are paid in tokens out of your own bag, so a launch and an
        immediate close costs you tokens. There is no oracle, no margin call and no liquidation — and no
        deadline either, so nothing forces the close.
      </p>

      <button type="button" className="btn btn-primary" disabled={Boolean(blocker) || busy} onClick={launch}>
        {busy ? "Working…" : (blocker ?? `Launch at ${multiple.toFixed(2)}x`)}
      </button>

      <TxStatus state={state} onDismiss={reset} />
    </div>
  );
}

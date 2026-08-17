"use client";

import { useState } from "react";
import { formatEther, parseEther } from "viem";
import { pumpAbi } from "@/lib/abi";
import { DEPLOYMENT, publicClient } from "@/lib/chain";
import { formatEth, useBalances, usePool } from "@/lib/pump";
import { useTx } from "@/lib/tx";
import { useWallet } from "@/lib/wallet";
import { TxStatus } from "./TxStatus";
import s from "./PoolPanel.module.css";

/**
 * The capital pool: the ETH every levered buy is borrowed from.
 *
 * The receipt is fixed at one CBP-LP per wei, in both directions. That is worth
 * saying plainly on the screen, because it is not a vault share: it does not
 * grow, there is no yield, and the pool does not distribute what the round
 * trips leave behind. What it can do is come up short — if a position closes
 * underwater, the ETH that comes back is less than went out, `totalSupply`
 * exceeds the balance, and redemption is first-come-first-served.
 *
 * So the panel shows both sides: what is redeemable right now, and what is out
 * in open positions. The contract reports "you do not hold that many" and "the
 * ETH is not here" as two different errors, and this keeps them apart too.
 */
export function PoolPanel() {
  const wallet = useWallet();
  const { data: pool, refresh: refreshPool } = usePool();
  const { data: balances, refresh: refreshBalances } = useBalances(wallet.account);
  const { state, send, reset } = useTx();

  const [depositEth, setDepositEth] = useState("");
  const [withdrawLp, setWithdrawLp] = useState("");

  const busy = state.phase === "signing" || state.phase === "pending";
  const connected = Boolean(wallet.account && !wallet.wrongNetwork);

  const depositWei = toWei(depositEth);
  const withdrawWei = toWei(withdrawLp);

  const overBalance = Boolean(balances && withdrawWei && withdrawWei > balances.lp);
  const overLiquidity = Boolean(pool && withdrawWei && !overBalance && withdrawWei > pool.liquidity);

  async function run(label: string, call: () => Promise<`0x${string}`>) {
    const ok = await send([{ label, run: call }]);
    if (ok) {
      void refreshPool();
      void refreshBalances();
      setDepositEth("");
      setWithdrawLp("");
    }
  }

  return (
    <div className="card">
      <h2 className={s.title}>The pool</h2>
      <p className={s.lede}>
        Deposit ETH, get CBP-LP one for one, burn it back for the same amount. No share price and no yield —
        this is a receipt, not a vault share. Every launch on this site borrows its leverage from here.
      </p>

      <dl className={s.stats}>
        <div>
          <dt>Redeemable now</dt>
          <dd className="num">{pool ? `${formatEth(pool.liquidity)} ETH` : "…"}</dd>
        </div>
        <div>
          <dt>Out in positions</dt>
          <dd className="num">{pool ? `${formatEth(pool.deployed)} ETH` : "…"}</dd>
        </div>
        <div>
          <dt>Receipts in issue</dt>
          <dd className="num">{pool ? formatEth(pool.totalSupply) : "…"}</dd>
        </div>
      </dl>

      {!connected ? (
        <p className="muted">Connect a wallet on Robinhood Chain to deposit or withdraw.</p>
      ) : (
        <div className={s.forms}>
          <div className={s.form}>
            <label className="label" htmlFor="cb-deposit">
              Deposit ETH
            </label>
            <div className={s.line}>
              <input
                id="cb-deposit"
                className="input"
                inputMode="decimal"
                placeholder="0.0"
                value={depositEth}
                onChange={(e) => setDepositEth(e.target.value)}
              />
              <button
                type="button"
                className="btn"
                disabled={busy || !depositWei}
                onClick={() =>
                  void run("Depositing", async () => {
                    const { request } = await publicClient.simulateContract({
                      account: wallet.account!,
                      address: DEPLOYMENT.pump,
                      abi: pumpAbi,
                      functionName: "deposit",
                      value: depositWei,
                    });
                    return wallet.walletClient!.writeContract(request);
                  })
                }
              >
                Deposit
              </button>
            </div>
            <p className={s.hint}>Wallet: {balances ? `${formatEth(balances.eth)} ETH` : "…"}</p>
          </div>

          <div className={s.form}>
            <label className="label" htmlFor="cb-withdraw">
              Withdraw CBP-LP
            </label>
            <div className={s.line}>
              <input
                id="cb-withdraw"
                className="input"
                inputMode="decimal"
                placeholder="0.0"
                value={withdrawLp}
                onChange={(e) => setWithdrawLp(e.target.value)}
              />
              <button
                type="button"
                className="btn"
                disabled={busy || !withdrawWei || overBalance || overLiquidity}
                onClick={() =>
                  void run("Withdrawing", async () => {
                    const { request } = await publicClient.simulateContract({
                      account: wallet.account!,
                      address: DEPLOYMENT.pump,
                      abi: pumpAbi,
                      functionName: "withdraw",
                      args: [withdrawWei!],
                    });
                    return wallet.walletClient!.writeContract(request);
                  })
                }
              >
                Withdraw
              </button>
            </div>
            <p className={s.hint}>
              You hold {balances ? formatEth(balances.lp) : "…"} CBP-LP
              {balances && balances.lp > 0n && (
                <>
                  {" · "}
                  <button
                    type="button"
                    className={s.max}
                    /* formatEther, not the display formatter: thousands
                       separators come back out of this input as unparseable. */
                    onClick={() => setWithdrawLp(formatEther(balances.lp))}
                  >
                    max
                  </button>
                </>
              )}
            </p>
            {overBalance && <p className={`${s.hint} bad`}>You do not hold that many receipts.</p>}
            {overLiquidity && (
              <p className={`${s.hint} bad`}>
                That much is not in the contract right now — it is out in open positions. It comes back as they
                close.
              </p>
            )}
          </div>
        </div>
      )}

      <TxStatus state={state} onDismiss={reset} />
    </div>
  );
}

function toWei(text: string): bigint | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const wei = parseEther(trimmed);
    return wei > 0n ? wei : undefined;
  } catch {
    return undefined;
  }
}

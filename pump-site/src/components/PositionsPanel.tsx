"use client";

import { pumpAbi } from "@/lib/abi";
import { DEPLOYMENT, publicClient, tokenUrl } from "@/lib/chain";
import { formatAmount, formatEth, shortAddress, usePositions, type Position } from "@/lib/pump";
import { useTx } from "@/lib/tx";
import { useWallet } from "@/lib/wallet";
import { TxStatus } from "./TxStatus";
import s from "./PositionsPanel.module.css";

/**
 * The creator's open bags, and the one button that unwinds them.
 *
 * Every column here is a number the contract stores. There is no "current
 * value" and no PnL, because there is nothing on chain to compute either from:
 * closing sells into a V4 pool at the price of the block it lands in, and the
 * contract exposes no quote for that. What the row can say honestly is how much
 * ETH has to be repaid before anything comes back, and it does.
 */
export function PositionsPanel() {
  const wallet = useWallet();
  const { data: positions, loading, error, refresh } = usePositions(wallet.account);
  const { state, send, reset } = useTx();

  if (!wallet.account) {
    return (
      <div className="card">
        <p className="muted">Connect a wallet to see your positions.</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="card">
        <p className="bad">Could not read your positions.</p>
        <p className="faint small">{error}</p>
      </div>
    );
  }

  if (loading && !positions) {
    return (
      <div className="card">
        <p className="muted">Reading the chain…</p>
      </div>
    );
  }

  if (!positions || positions.length === 0) {
    return (
      <div className="card">
        <p className="muted">No open positions. Launch something.</p>
      </div>
    );
  }

  const busy = state.phase === "signing" || state.phase === "pending";

  async function close(position: Position) {
    const account = wallet.account;
    const client = wallet.walletClient;
    if (!account || !client) return;

    const ok = await send([
      {
        label: `Closing position ${position.id}`,
        run: async () => {
          const { request } = await publicClient.simulateContract({
            account,
            address: DEPLOYMENT.pump,
            abi: pumpAbi,
            functionName: "closePosition",
            args: [position.id],
          });
          return client.writeContract(request);
        },
      },
    ]);

    if (ok) void refresh();
  }

  return (
    <>
      <div className={s.list}>
        {positions.map((p) => (
          <div className={s.row} key={`${p.id}`}>
            <div className={s.head}>
              <h3 className={s.title}>
                <a href={tokenUrl(p.token)} target="_blank" rel="noreferrer noopener">
                  {p.symbol}
                </a>
                <span className={s.id}>#{`${p.id}`}</span>
              </h3>
              <span className="faint small">{shortAddress(p.token)}</span>
            </div>

            <dl className={s.stats}>
              <div>
                <dt>Bag</dt>
                <dd className="num">{formatAmount(p.amount, p.decimals, 0)}</dd>
              </div>
              <div>
                <dt>Of which borrowed</dt>
                <dd className="num">{formatAmount(p.bought, p.decimals, 0)}</dd>
              </div>
              <div>
                <dt>Owed to the pool</dt>
                <dd className="num">{formatEth(p.debtEth)} ETH</dd>
              </div>
            </dl>

            <button type="button" className="btn" disabled={busy} onClick={() => void close(p)}>
              Close
            </button>
          </div>
        ))}
      </div>

      <p className={s.note}>
        Closing sells as much of the bag as it takes to repay {""}
        the ETH above, exactly, and sends you the rest. How much that is depends on the pool at the moment the
        transaction lands — the contract offers no quote for it in advance, so this page does not invent one. If
        the whole bag will not cover the debt, the close still goes through and the pool wears the shortfall.
      </p>

      <TxStatus state={state} onDismiss={reset} />
    </>
  );
}

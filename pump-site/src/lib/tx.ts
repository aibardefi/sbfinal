"use client";

/**
 * Sending a transaction, and saying where we are.
 *
 * Every step simulates before it signs. `simulateContract` runs the call
 * against current state and throws the contract's own custom error, which
 * `describeError` turns into a sentence — so "the pool has 0.4 ETH and this
 * needs 12" appears *before* the wallet popup rather than as a failed
 * transaction somebody has already paid gas for. Nothing here may be replaced
 * with a client-side guess at the same limit: the guess and the contract will
 * disagree eventually, and the contract is the one that decides.
 *
 * A mined receipt is checked for `status === "reverted"`. A transaction can be
 * included and still have failed; treating "we got a receipt" as success is how
 * a UI reports a launch that does not exist.
 */

import { useCallback, useState } from "react";
import type { Hash } from "viem";
import { publicClient } from "./chain";
import { describeError } from "./pump";

export type TxPhase = "idle" | "signing" | "pending" | "done" | "error";

export type TxState = {
  phase: TxPhase;
  /** What is happening, in words — "Launching CAPY", "Closing position 12". */
  label?: string;
  hash?: Hash;
  error?: string;
  step: number;
  total: number;
};

export type Step = {
  label: string;
  run: () => Promise<Hash>;
  /** A better sentence for this step's failures than the shared one. */
  describe?: (e: unknown) => string | undefined;
};

const IDLE: TxState = { phase: "idle", step: 0, total: 0 };

export function useTx() {
  const [state, setState] = useState<TxState>(IDLE);

  const reset = useCallback(() => setState(IDLE), []);

  const send = useCallback(async (steps: Step[]): Promise<boolean> => {
    for (let i = 0; i < steps.length; i++) {
      const { label, run, describe } = steps[i];
      setState({ phase: "signing", label, step: i + 1, total: steps.length });

      let hash: Hash;
      try {
        hash = await run();
      } catch (e) {
        const error = (describe ?? describeError)(e);
        // No message means the visitor closed the wallet prompt. Go quiet rather
        // than leaving a red box explaining their own decision back to them.
        setState(error ? { phase: "error", label, error, step: i + 1, total: steps.length } : IDLE);
        return false;
      }

      setState({ phase: "pending", label, hash, step: i + 1, total: steps.length });
      try {
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status === "reverted") {
          setState({
            phase: "error",
            label,
            hash,
            error: "The transaction was mined but reverted. Nothing changed.",
            step: i + 1,
            total: steps.length,
          });
          return false;
        }
      } catch {
        setState({
          phase: "error",
          label,
          hash,
          error: "Lost track of the transaction. Check the explorer before trying again.",
          step: i + 1,
          total: steps.length,
        });
        return false;
      }
    }

    setState((s) => ({ ...s, phase: "done" }));
    return true;
  }, []);

  return { state, send, reset };
}

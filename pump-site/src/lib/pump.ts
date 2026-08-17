"use client";

/**
 * Everything this site knows about CBPump, and how it learns it.
 *
 * All reads go over the public RPC, never through the wallet, so the page is
 * the same page before anything is connected. Nothing here writes: the writes
 * live in `tx.ts` and in the panels, so there is one place to look for anything
 * that can spend money.
 *
 * The one rule this module exists to keep: **no number appears here that the
 * chain did not answer.** CBPump has no quote function at any layer — not in
 * `UniswapV4Swapper`, not in `CBPump`, and a Uniswap Quoter was considered and
 * rejected in the protocol repo — so there is deliberately no "you would get
 * back X" anywhere below. A position's worth is whatever the pool pays at the
 * moment the close lands, and inventing a preview would be inventing a promise.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeFunctionData,
  formatEther,
  formatUnits,
  parseUnits,
  type Address,
  type Hash,
} from "viem";
import { erc20Abi, pumpAbi } from "./abi";
import { DEPLOYMENT, publicClient } from "./chain";

export { shortAddress } from "./chain";

// ----------------------------------------------------------------------
// Shapes
// ----------------------------------------------------------------------

export type Pool = {
  /** ETH sitting in the contract — what a withdrawal or a levered buy can use. */
  liquidity: bigint;
  /** CBP-LP in issue. One receipt per wei ever deposited, minus what was burned. */
  totalSupply: bigint;
  /** `totalSupply - liquidity` when positive: ETH out in open positions. */
  deployed: bigint;
  minLeverageBps: bigint;
  maxLeverageBps: bigint;
};

export type Position = {
  id: bigint;
  owner: Address;
  token: Address;
  /** The whole bag: the owner's own tokens plus what leverage bought. */
  amount: bigint;
  /** ETH the pool spent on the levered part. Repaid out of the sale on close. */
  debtEth: bigint;
  /** The levered portion alone. */
  bought: bigint;
  symbol: string;
  decimals: number;
};

export type Launch = {
  positionId: bigint;
  creator: Address;
  token: Address;
  /** What the creator attached — the whole of it went into the first buy. */
  ethSpentOnFirstBuy: bigint;
  /** Tokens that first buy delivered. */
  firstBuy: bigint;
  block: bigint;
  txHash: Hash;
  /** Seconds since the epoch, from the block. Absent if the block read failed. */
  timestamp?: number;
  name?: string;
  symbol?: string;
  decimals?: number;
  description?: string;
  imageURI?: string;
  socials?: string;
  /** Leverage the position was opened at, derived from `PositionOpened`. */
  leverageBps?: bigint;
  /** True once a `PositionClosed` for this id has been seen. */
  closed?: boolean;
};

// ----------------------------------------------------------------------
// Reads
// ----------------------------------------------------------------------

export async function loadPool(): Promise<Pool> {
  const [liquidity, totalSupply, minLeverageBps, maxLeverageBps] = await Promise.all([
    publicClient.getBalance({ address: DEPLOYMENT.pump }),
    publicClient.readContract({ address: DEPLOYMENT.pump, abi: pumpAbi, functionName: "totalSupply" }),
    publicClient.readContract({ address: DEPLOYMENT.pump, abi: pumpAbi, functionName: "MIN_LEVERAGE_BPS" }),
    publicClient.readContract({ address: DEPLOYMENT.pump, abi: pumpAbi, functionName: "MAX_LEVERAGE_BPS" }),
  ]);

  return {
    liquidity,
    totalSupply,
    // The contract's own solvency condition is `balance >= totalSupply`. When it
    // does not hold, the difference is not missing — it is lent out, and it comes
    // back when positions close.
    deployed: totalSupply > liquidity ? totalSupply - liquidity : 0n,
    minLeverageBps,
    maxLeverageBps,
  };
}

export async function loadPositions(owner: Address): Promise<Position[]> {
  const ids = await publicClient.readContract({
    address: DEPLOYMENT.pump,
    abi: pumpAbi,
    functionName: "positionsOf",
    args: [owner],
  });
  if (ids.length === 0) return [];

  const raw = await Promise.all(
    ids.map((id) =>
      publicClient.readContract({
        address: DEPLOYMENT.pump,
        abi: pumpAbi,
        functionName: "positions",
        args: [id],
      })
    )
  );

  // One metadata read per distinct token, not per position: a creator with three
  // positions in the same coin should not ask the chain its symbol three times.
  const tokens = [...new Set(raw.map((p) => p[1].toLowerCase() as Address))];
  const meta = await readTokenMeta(tokens);

  return raw.map((p, i) => {
    const token = p[1];
    const m = meta.get(token.toLowerCase());
    return {
      id: ids[i],
      owner: p[0],
      token,
      amount: p[2],
      debtEth: p[3],
      bought: p[4],
      symbol: m?.symbol ?? "?",
      decimals: m?.decimals ?? 18,
    };
  });
}

type TokenMeta = { name?: string; symbol?: string; decimals?: number };

/** `name`/`symbol`/`decimals` for a set of tokens, one multicall for the lot. */
async function readTokenMeta(tokens: Address[]): Promise<Map<string, TokenMeta>> {
  const out = new Map<string, TokenMeta>();
  if (tokens.length === 0) return out;

  const results = await Promise.all(
    tokens.map(async (token) => {
      const [name, symbol, decimals] = await Promise.all([
        publicClient
          .readContract({ address: token, abi: erc20Abi, functionName: "name" })
          .catch(() => undefined),
        publicClient
          .readContract({ address: token, abi: erc20Abi, functionName: "symbol" })
          .catch(() => undefined),
        publicClient
          .readContract({ address: token, abi: erc20Abi, functionName: "decimals" })
          .catch(() => undefined),
      ]);
      return [token.toLowerCase(), { name, symbol, decimals }] as const;
    })
  );

  for (const [key, meta] of results) out.set(key, meta);
  return out;
}

/**
 * How far back a single `eth_getLogs` may reach.
 *
 * Public endpoints usually cap the span and answer an error rather than a
 * truncated list, so the scan walks backwards in windows instead of asking for
 * the whole history at once. Newest first, because the feed shows the newest
 * and there is no reason to read five months of history to draw ten cards.
 */
const LOG_WINDOW = 50_000n;

/** How many launches the feed asks for before it stops walking backwards. */
const FEED_SIZE = 24;

export async function loadLaunches(limit = FEED_SIZE): Promise<Launch[]> {
  const head = await publicClient.getBlockNumber();
  const found: Launch[] = [];

  let to = head;
  while (to >= DEPLOYMENT.deployBlock && found.length < limit) {
    const from = to - LOG_WINDOW + 1n > DEPLOYMENT.deployBlock ? to - LOG_WINDOW + 1n : DEPLOYMENT.deployBlock;

    const logs = await publicClient.getContractEvents({
      address: DEPLOYMENT.pump,
      abi: pumpAbi,
      eventName: "Launched",
      fromBlock: from,
      toBlock: to,
    });

    // Newest first within the window; the walk is already newest-first across them.
    for (const log of [...logs].reverse()) {
      const a = log.args;
      if (a.positionId === undefined || !a.creator || !a.token) continue;
      found.push({
        positionId: a.positionId,
        creator: a.creator,
        token: a.token,
        ethSpentOnFirstBuy: a.ethSpentOnFirstBuy ?? 0n,
        firstBuy: a.firstBuy ?? 0n,
        block: log.blockNumber,
        txHash: log.transactionHash,
      });
      if (found.length >= limit) break;
    }

    if (from === DEPLOYMENT.deployBlock) break;
    to = from - 1n;
  }

  // The walk is newest-first already, but only because `eth_getLogs` answers in
  // block order. That is convention rather than a promise, and the feed's whole
  // claim is "newest first" — so sort rather than trust it.
  found.sort((a, b) => (b.block === a.block ? Number(b.positionId - a.positionId) : Number(b.block - a.block)));

  return enrich(found);
}

/**
 * Fill in everything `Launched` does not carry.
 *
 * The name, the blurb, the picture and the socials are handed to the launcher
 * inside `createToken`'s `tokenData` and are re-emitted by nothing — so the only
 * honest source is the launch transaction's own calldata, which the log gives us
 * the hash of. `name`/`symbol`/`decimals` come off the token itself; the two can
 * disagree, and when they do the token is right, so its answers win.
 */
async function enrich(launches: Launch[]): Promise<Launch[]> {
  if (launches.length === 0) return launches;

  const meta = await readTokenMeta(launches.map((l) => l.token));

  const [inputs, times, opens, closes] = await Promise.all([
    Promise.all(
      launches.map((l) =>
        publicClient
          .getTransaction({ hash: l.txHash })
          .then((tx) => decodeLaunchParams(tx.input))
          .catch(() => undefined)
      )
    ),
    Promise.all(
      launches.map((l) =>
        publicClient
          .getBlock({ blockNumber: l.block })
          .then((b) => Number(b.timestamp))
          .catch(() => undefined)
      )
    ),
    // `PositionOpened` fires in the same transaction and carries the two numbers
    // leverage is the ratio of. It is cheaper to read it back than to make the
    // creator's chosen multiple a thing the site remembers.
    Promise.all(
      launches.map((l) =>
        publicClient
          .getContractEvents({
            address: DEPLOYMENT.pump,
            abi: pumpAbi,
            eventName: "PositionOpened",
            args: { positionId: l.positionId },
            fromBlock: l.block,
            toBlock: l.block,
          })
          .then((logs) => logs[0]?.args)
          .catch(() => undefined)
      )
    ),
    Promise.all(
      launches.map((l) =>
        publicClient
          .getContractEvents({
            address: DEPLOYMENT.pump,
            abi: pumpAbi,
            eventName: "PositionClosed",
            args: { positionId: l.positionId },
            fromBlock: l.block,
            toBlock: "latest",
          })
          .then((logs) => logs.length > 0)
          .catch(() => false)
      )
    ),
  ]);

  return launches.map((l, i) => {
    const m = meta.get(l.token.toLowerCase());
    const p = inputs[i];
    const open = opens[i];
    const leverageBps =
      open && open.deposited && open.deposited > 0n && open.bought !== undefined
        ? ((open.deposited + open.bought) * 10_000n) / open.deposited
        : undefined;

    return {
      ...l,
      name: m?.name ?? p?.name,
      symbol: m?.symbol ?? p?.symbol,
      decimals: m?.decimals,
      description: p?.description,
      imageURI: p?.imageURI,
      socials: p?.socials,
      timestamp: times[i],
      leverageBps,
      closed: closes[i],
    };
  });
}

/** The launch's own arguments, read back out of the transaction that made it. */
function decodeLaunchParams(input: `0x${string}`) {
  const { functionName, args } = decodeFunctionData({ abi: pumpAbi, data: input });
  if (functionName !== "launchAndOpenPosition") return undefined;
  return args[0];
}

/** What a creator's `socials` blob turns out to hold, when it is JSON at all. */
export function parseSocials(socials?: string): { x?: string; telegram?: string } {
  if (!socials) return {};
  try {
    const parsed: unknown = JSON.parse(socials);
    if (!parsed || typeof parsed !== "object") return {};
    const rec = parsed as Record<string, unknown>;
    const pick = (v: unknown) => (typeof v === "string" && v.startsWith("https://") ? v : undefined);
    return { x: pick(rec.x), telegram: pick(rec.telegram) };
  } catch {
    // Free-form field, so a creator may put anything in it. Not our business to
    // repair — just do not render it as a link.
    return {};
  }
}

// ----------------------------------------------------------------------
// Hooks
// ----------------------------------------------------------------------

/** Milliseconds between refreshes while the tab is in front. */
const POLL_MS = 30_000;

/**
 * Poll a read, and stop polling when nobody is looking.
 *
 * A hidden tab that keeps asking is a page that costs the one RPC endpoint
 * money for nothing; it also comes back stale-looking after a long sleep, which
 * the immediate refresh on `visibilitychange` fixes.
 *
 * The generation counter is what stops a slow answer from overwriting a newer
 * one — the failure that shows a visitor a balance from before their own
 * transaction landed.
 *
 * `load` must be stable: either a module-level function or something the caller
 * has already put through `useCallback`. Every hook below does. It is the one
 * dependency of the whole machine, and passing a fresh closure each render would
 * restart the interval on every keystroke elsewhere on the page.
 *
 * Nothing here sets state on the way in — not `loading`, not a reset when the
 * connected address changes. Both are derived instead: an answer is stamped
 * with the `load` that produced it, so an answer belonging to the previous
 * account is simply not this hook's answer any more, and "loading" is what
 * "no answer and no error yet" already means. A stored copy of either would
 * have to be written from inside the effect, which is a cascade of renders for
 * something the render already knows.
 */
function usePolled<T>(load: () => Promise<T>, enabled = true) {
  const [state, setState] = useState<{ data?: T; error?: string; from?: () => Promise<T> }>({});
  const generation = useRef(0);

  const run = useCallback(async () => {
    if (!enabled) return;
    const mine = ++generation.current;
    try {
      const next = await load();
      if (mine === generation.current) setState({ data: next, from: load });
    } catch (e) {
      if (mine === generation.current) {
        setState({ error: e instanceof Error ? e.message : String(e), from: load });
      }
    }
  }, [enabled, load]);

  useEffect(() => {
    /* The lint rule sees a call that eventually writes state and assumes a
       synchronous cascade. There is none: every `setState` in `run` is behind
       an `await` on an RPC round trip, which is the "callback from an external
       system" the rule exists to allow. Kicking the first read off from
       anywhere else would just be the same call wearing a disguise. */
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void run();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void run();
    }, POLL_MS);
    const onShow = () => {
      if (document.visibilityState === "visible") void run();
    };
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [run]);

  const current = enabled && state.from === load ? state : {};

  return {
    data: current.data,
    error: current.error,
    loading: enabled && current.data === undefined && current.error === undefined,
    refresh: run,
  };
}

export function usePool() {
  return usePolled(loadPool);
}

export function usePositions(account?: Address) {
  const load = useCallback(() => loadPositions(account as Address), [account]);
  return usePolled(load, Boolean(account));
}

const loadFeed = () => loadLaunches();

export function useLaunches() {
  return usePolled(loadFeed);
}

/** The visitor's own ETH and CBP-LP, for the pool panel. */
export function useBalances(account?: Address) {
  const load = useCallback(async () => {
    const address = account as Address;
    const [eth, lp] = await Promise.all([
      publicClient.getBalance({ address }),
      publicClient.readContract({
        address: DEPLOYMENT.pump,
        abi: pumpAbi,
        functionName: "balanceOf",
        args: [address],
      }),
    ]);
    return { eth, lp };
  }, [account]);
  return usePolled(load, Boolean(account));
}

// ----------------------------------------------------------------------
// Numbers in and out
// ----------------------------------------------------------------------

/**
 * A readable amount. Never feed this back into `parseUnits` — the separators
 * make it unparseable, which is why `exact` exists beside it.
 */
export function formatAmount(value: bigint, decimals: number, maxFractionDigits = 4): string {
  const asNumber = Number(formatUnits(value, decimals));
  if (asNumber === 0) return "0";
  if (asNumber < 0.0001) return "<0.0001";
  return asNumber.toLocaleString("en-US", { maximumFractionDigits: maxFractionDigits });
}

/** The full value, and the one to put in an input the visitor may then submit. */
export function exactAmount(value: bigint, decimals: number): string {
  return formatUnits(value, decimals);
}

/** ETH at six places: a launch first buy is on the order of 0.0126 ETH. */
export function formatEth(value: bigint, digits = 6): string {
  const asNumber = Number(formatEther(value));
  if (asNumber === 0) return "0";
  if (asNumber < 1 / 10 ** digits) return `<${(1 / 10 ** digits).toFixed(digits)}`;
  return asNumber.toLocaleString("en-US", { maximumFractionDigits: digits });
}

export function parseAmount(text: string, decimals: number): bigint | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    const value = parseUnits(trimmed, decimals);
    return value < 0n ? undefined : value;
  } catch {
    return undefined;
  }
}


/** Leverage as the contract takes it: bps, clamped to its own bounds. */
export function toLeverageBps(multiple: number, min: bigint, max: bigint): bigint {
  const bps = BigInt(Math.round(multiple * 100) * 100);
  return bps < min ? min : bps > max ? max : bps;
}

export function ago(timestamp?: number): string | undefined {
  if (!timestamp) return undefined;
  const seconds = Math.max(0, Math.floor(Date.now() / 1000) - timestamp);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

// ----------------------------------------------------------------------
// Reverts, in words
// ----------------------------------------------------------------------

/**
 * The contract's own revert, as a sentence.
 *
 * Every write simulates first, so this is what the visitor reads *instead of*
 * paying for a failed transaction. Returning `undefined` means "they closed the
 * wallet" — not an error, and not something to put in a red box.
 */
export function describeError(e: unknown): string | undefined {
  if (isUserRejection(e)) return undefined;

  const revert = e instanceof BaseError ? e.walk((err) => err instanceof ContractFunctionRevertedError) : undefined;

  if (revert instanceof ContractFunctionRevertedError) {
    const name = revert.data?.errorName;
    const args = (revert.data?.args ?? []) as readonly unknown[];

    switch (name) {
      case "InsufficientLiquidity": {
        const [requested, available] = args as [bigint, bigint];
        return `The pool has ${formatEth(available)} ETH and this needs ${formatEth(requested)}. Wait for a position to close, or top the pool up.`;
      }
      case "LeverageOutOfBounds":
        return "That multiple is outside what the contract accepts.";
      case "ZeroAmount":
        return "Zero does nothing here. Put in an amount.";
      case "NoPosition":
        return "That position no longer exists — it has already been closed.";
      case "NotPositionOwner":
        return "That position belongs to another address.";
      case "TransferAmountMismatch":
        return "The token did not deliver what it was asked for, so nothing was opened.";
      case "TokenBudgetExceeded":
        return "The whole bag would not cover the debt at this price. Closing is still possible; the shortfall lands on the pool.";
      case "LaunchFailed":
        return "The launcher did not create the token. It only exists on chain 4663.";
      case "NotNativePool":
        return "That pool is not paired against ETH, and this contract only trades the ones that are.";
      case "NativeTransferFailed":
        return "The ETH transfer was refused by the receiving address.";
      case "ERC20InsufficientBalance":
        return "You do not hold that many.";
      case "ReentrancyGuardReentrantCall":
        return "The contract refused a re-entrant call. Try again on its own.";
      default:
        if (name) return `The contract refused this: ${name}.`;
    }
  }

  if (e instanceof BaseError) return e.shortMessage;
  return e instanceof Error ? e.message : "Something went wrong.";
}

export function isUserRejection(e: unknown): boolean {
  const message = e instanceof Error ? `${e.message}` : String(e);
  return /user rejected|user denied|rejected the request|4001/i.test(message);
}

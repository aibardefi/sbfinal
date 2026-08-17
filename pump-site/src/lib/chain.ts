/**
 * The chain, the deployment, and the read-only client.
 *
 * Reads go over `RPC_URL` rather than through the visitor's wallet, so the
 * launch feed, the pool's liquidity and the leverage bounds are the real ones
 * for somebody who has connected nothing — and so a wallet pointed at another
 * network still renders a correct page under the "switch network" prompt.
 * Writes are the only thing that need a wallet.
 *
 * The address below is the ERC1967 **proxy**. CBPump's state lives there and
 * the implementation is a bare logic contract: calling it directly reads
 * zeroes, and its `nextPositionId` is 0 for exactly that reason.
 */

import { createPublicClient, defineChain, http, type Address } from "viem";
import { EXPLORER_ORIGIN, RPC_URL } from "./rpc";

export const robinhoodChain = defineChain({
  id: 4663,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "Blockscout", url: EXPLORER_ORIGIN } },
  // Multicall3 at its canonical, deterministic address — the same one viem's
  // own chain registry records for Robinhood Chain. Registering it is what lets
  // the client below fold a screenful of per-token reads into one eth_call.
  contracts: {
    multicall3: { address: "0xca11bde05977b3631167028862be2a173976ca11" },
  },
});

/**
 * Deployment manifest for chain 4663, copied from
 * `ui-pump/deployments/4663.json` in the protocol repo — the file the deploy
 * script itself writes and the only record of which proxy is live.
 *
 * `deployBlock` is load-bearing here in a way it is not on the lending site:
 * the launch feed is built from `Launched` logs and has to start somewhere, and
 * starting later than the first launch would silently hide it.
 *
 * `poolManager` and `launcher` are recorded, not called. The launcher in
 * particular is a compiled-in constant of CBPump — there is no setter and no
 * admin path to repoint it — so this copy is documentation, and the contract is
 * the authority.
 */
export const DEPLOYMENT = {
  chainId: 4663,
  /** The proxy. This is the protocol; never talk to the implementation. */
  pump: "0x1C522a59C6e790671BA4eB328587106033E9fc03" as Address,
  implementation: "0x7Bc87fb218840Eb0BAAe9228d9ac1B222CF64c6A" as Address,
  poolManager: "0x8366a39CC670B4001A1121B8F6A443A643e40951" as Address,
  launcher: "0x0000FffFBE8efE702c8703aE3477FF5dE3d319C0" as Address,
  deployBlock: 38372609n,
} as const;

/** What a launch pool looks like, fixed by the launcher and by CBPump's constants. */
export const LAUNCH_POOL = {
  fee: 2500,
  tickSpacing: 25,
  hooks: "0x0000000000000000000000000000000000000000" as Address,
  /** Native sorts below every address, so ETH is always `currency0`. */
  native: "0x0000000000000000000000000000000000000000" as Address,
} as const;

export const publicClient = createPublicClient({
  chain: robinhoodChain,
  transport: http(RPC_URL),
  batch: { multicall: true },
});

/** `0x1C52…fc03`. Lives here, not in `pump.ts`, because that module is
    `"use client"` and the footer that shows the proxy address is not. */
export const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

export const txUrl = (hash: string) => `${EXPLORER_ORIGIN}/tx/${hash}`;
export const addressUrl = (address: string) => `${EXPLORER_ORIGIN}/address/${address}`;
export const tokenUrl = (address: string) => `${EXPLORER_ORIGIN}/token/${address}`;

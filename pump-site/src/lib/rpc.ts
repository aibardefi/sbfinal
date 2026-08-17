/**
 * Where this page is allowed to talk, as one value.
 *
 * The client and the Content-Security-Policy are written in two different
 * places — `layout.tsx` builds `connect-src` from `RPC_ORIGIN`, `chain.ts`
 * dials `RPC_URL` — and this module is what stops them drifting apart. Held
 * away from `chain.ts` because `layout.tsx` is a server component and has no
 * business importing viem to learn one hostname.
 *
 * `public/_headers` carries the same origin a third time, because Cloudflare
 * reads that file as plain text and no build can derive it. `npm run check:csp`
 * compares the three.
 */

/** Origin only — no path. This is the form a CSP directive takes. */
export const RPC_ORIGIN = "https://rpc.mainnet.chain.robinhood.com";

/** The endpoint itself. Robinhood Chain mainnet serves JSON-RPC at the root. */
export const RPC_URL = `${RPC_ORIGIN}/`;

/** Block explorer, for "view transaction" and "view token" links. */
export const EXPLORER_ORIGIN = "https://robinhoodchain.blockscout.com";

# capyboost.vip

A front end for **CBPump** — the launchpad contract in `XUser77/sb`, `src/pump/`.
Nothing in that repo was changed; this reads and signs against what is already
deployed.

Unrelated to $CB and to cykablyat.vip. It lives in this repo only until it gets
one of its own, and is kept out of the parent build by `pump-site` in the root
`tsconfig.json` exclude and `eslint.config.mjs` ignores.

```bash
npm install
npm run build      # static export into out/
npm run preview    # build, then serve out/ with the real headers on :6677
npm run check:csp  # the meta policy and public/_headers must agree
```

## Deploying

The domain `capyboost.vip` is registered on Cloudflare. Serve it from a **second
Cloudflare Pages project** on this same repo — not the one that builds
cykablyat.vip:

| Field | Value |
| --- | --- |
| Root directory | `pump-site` |
| Build command | `npm run build` |
| Build output | `out` |

`public/_headers` is then read at deploy time and becomes real response headers,
including `frame-ancestors`, which a `<meta>` CSP cannot carry and which is the
one that stops a signing UI being framed. Keep Cloudflare's *Browser Cache TTL*
on **Respect Existing Headers**, or it overrides the revalidation rules in that
file.

## The contract

Proxy `0x1C522a59C6e790671BA4eB328587106033E9fc03` on Robinhood Chain (4663),
deploy block 38372609. Addresses live in `src/lib/chain.ts`, copied from
`ui-pump/deployments/4663.json` in the protocol repo.

Four screens, and each is one contract call:

| | |
| --- | --- |
| Launch | `launchAndOpenPosition` — creates the token, locks the LP, first-buys with your ETH, levers it with the pool's |
| Feed | `Launched` logs from the deploy block; name, blurb and picture decoded out of each launch's own calldata |
| Positions | `positionsOf` / `positions`, and `closePosition` |
| Pool | `deposit` / `withdraw`, CBP-LP one for one with ETH |

`openPosition` — levering a token that already exists — is in the ABI and not on
the screen. It needs a V4 `PoolKey` the visitor has no way to supply.

## Rules this site keeps

**No number appears that the chain did not answer.** CBPump has no quote
function at any layer, so there is no "you would get back X" on a position and
no price or market cap in the feed. What a bag is worth is what the pool pays in
the block the close lands in.

**Every write simulates first.** `simulateContract` runs the call against
current state, so the contract's own revert reaches the visitor as a sentence
instead of a paid-for failure. Do not replace it with a client-side guess at the
same limit — the guess and the contract will disagree eventually, and the
contract is the one that decides.

**`img-src` is open to any https host, deliberately.** A launch's picture is a
URL the creator typed; it is stored in the launcher's token data and nowhere
else, and no allowlist could be right. Everything else in the policy — scripts,
styles, fonts, frames, XHR — stays locked to this origin plus the RPC and the
WalletConnect relay. `frame-ancestors 'none'` is in `public/_headers`, which is
why this has to be served by something that sends headers.

**`browserslist` in `package.json` stays.** Without it Next emits a class static
block into its own runtime chunk; Safari below 16.4 cannot parse it, the chunk
dies, and nothing hydrates — on old iPhones only, silently.

## Not verified from the sandbox

The agent proxy blocks `rpc.mainnet.chain.robinhood.com`, so no read here has
been run against the live chain and no transaction has been signed. The build,
the lint, the CSP check and the layout are verified; the chain reads are not.

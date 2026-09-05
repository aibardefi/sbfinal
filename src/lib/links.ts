/**
 * The $CB token's public address — the one people buy and verify.
 *
 * This is the token the lending contract lends: `CB()` on `CBLending` returns
 * it, and its supply is exactly 1,000,000,000. It is still written out here as a
 * literal rather than imported from `DEPLOYMENT`, and that is not duplication to
 * be tidied away. `DEPLOYMENT.cb` follows whichever lending contract the borrow
 * screen is pointed at; if that address is repointed again, an imported value
 * would silently redirect "Buy $CB" at whatever token the new deployment happens
 * to lend. A buy link that moves on its own is how a memecoin site sends its own
 * visitors to a counterfeit. Two addresses that must agree, kept apart so that
 * disagreeing is visible, is the same arrangement as `BORROWED` and
 * `Market.cbSymbol`.
 *
 * ⚠️ **REPOINTED 2026-09-05 TO THE REDEPLOY'S TOKEN, BY THE OWNER'S DECISION
 * RATHER THAN BY FOLLOWING THE CONTRACT.** That is the arrangement above working
 * as intended: the lending proxy moved to a new token and this constant did not
 * move with it, the disagreement was visible and named, and a person then chose.
 * Anything that changes it again should be the same act, not a side effect.
 *
 * ⚠️ **IT ANSWERS `CAPYBOOST`, NOT `CB`, AND THAT IS EXPECTED.** Read off chain:
 * name `CapyBoost`, symbol `CAPYBOOST`, supply exactly 1,000,000,000 × 1e18. The
 * site's copy says "$CB" throughout and always has; the on-chain symbol has now
 * been three different things under it (`WN`, `CB`, `CAPYBOOST`), which is what
 * `Market.cbSymbol` is read on every poll to keep visible.
 *
 * Set to `null` to take every public reference to an address off the site at
 * once: `BUY_URL` goes back to `"#"` and the copy chip on the first screen
 * returns to "coming soon".
 */
export const TOKEN_ADDRESS: string | null = "0xc0DF3f08d055adec33aC9F98cF03450Fd8999B52";

/**
 * WETH on Robinhood Chain — the input for the COLLATERAL buy links only.
 *
 * ⚠️ **NO LONGER THE INPUT FOR $CB.** See `NATIVE_CURRENCY` below: the $CB pool
 * is a Uniswap V4 pool paired against native ETH, so a WETH input opens a swap
 * screen with nothing to swap. This constant survives because every collateral
 * whitelisted so far has been a V3 WETH pair.
 *
 * What follows is the reasoning that USED to make this the $CB input, kept
 * because it is the reason the file changed rather than because it is still
 * true. Of the previous token it said: the swap is pinned to CB/WETH because
 * that is the only pool that exists — `getPool(CB, WETH, fee)` answers with an
 * address for the 1% tier and `address(0)` for the rest — and it is also the
 * pool the lending contract prices its own debt against
 * (`0x3Ad2640Aa2a81d82117c8142BA82d45FfE8308b3`), so what a visitor buys at and
 * what the borrow screen quotes are the same market rather than two that
 * usually agree.
 *
 * ⚠️ Every address in that paragraph belongs to `0xab46accE…`. For the current
 * token there is no WETH pool at ANY tier — `getPool` against WETH answers
 * `address(0)` at 1%, 0.3% and 0.05%, checked rather than assumed — because its
 * liquidity is a V4 native pair. The "buy where the contract quotes" property
 * still holds; the pairing it holds through is native ETH now.
 */
const WETH_ADDRESS = "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73";

/**
 * Native ETH, as Uniswap's interface names it in a URL.
 *
 * ⚠️ **A LITERAL `"ETH"`, NOT AN ADDRESS, AND NOT `address(0)`.** The swap page
 * takes the string for the native currency where it takes a contract address for
 * everything else. Substituting the zero address or the WETH address gives a page
 * that loads and cannot fill the input, which reads as the link working.
 */
const NATIVE_CURRENCY = "ETH";

/**
 * A swap on this chain, from one currency into one named token.
 *
 * Chain, input and output are all pinned rather than left to a search box —
 * typing a ticker into one is the single most reliable way to buy the wrong
 * coin, and on a chain of memecoins every ticker has a namesake.
 *
 * ⚠️ **THE INPUT IS A PARAMETER BECAUSE THE TWO LINKS NO LONGER AGREE ON IT.**
 * A pool here may be a Uniswap V3 pair against WETH or a V4 pair against native
 * ETH, and picking the wrong side does not fail loudly: the swap page opens
 * normally with an input the visitor cannot fund from that pool. $CB is V4 and
 * passes `NATIVE_CURRENCY`; collateral has been V3 throughout and keeps WETH as
 * the default.
 */
const swapUrl = (token: string, input: string = WETH_ADDRESS) =>
  `https://app.uniswap.org/swap?chain=robinhood&inputCurrency=${input}&outputCurrency=${token}`;

/**
 * Where "Buy $CB" points. Both screens that carry the button share it, so the
 * address can never land on one and not the other.
 *
 * While `TOKEN_ADDRESS` is null this is `"#"`, the site's convention for "not
 * wired up yet". `HeroSection`'s `handleCta` and the borrow screen's buy button
 * both catch `"#"` and say "soon" instead of opening a swap for nothing.
 */
export const BUY_URL = TOKEN_ADDRESS ? swapUrl(TOKEN_ADDRESS, NATIVE_CURRENCY) : "#";

/**
 * Where "Buy" beside the collateral picker points.
 *
 * The address is not a constant here and must not become one: it is whichever
 * token `collateralTokens()` returned and the visitor then chose, so a coin the
 * admin whitelists tomorrow gets a working buy link without this file changing —
 * and a coin taken off the list takes its link with it. That is the same rule
 * the picker itself follows, and the reason there is no roster of addresses in
 * `protocol/tokens.ts` to drift out of date.
 *
 * The input is WETH, which is the default rather than a claim about this
 * particular coin. Every collateral whitelisted so far has been a Uniswap V3
 * WETH pair, and for one of those this is the pool the borrow screen quotes
 * against rather than a second market that usually agrees.
 *
 * ⚠️ **A V4 COLLATERAL WOULD NEED `NATIVE_CURRENCY` HERE, AND NOTHING WOULD
 * REPORT THAT IT DID NOT.** The contract accepts collateral on either AMM now,
 * and a V4 pool is paired against native ETH — so a WETH input would open a swap
 * page the visitor cannot fund, which looks like a working link. It is left as
 * WETH deliberately: nothing is whitelisted on this deployment, so the V4 branch
 * cannot be exercised, and an untested guess is worse than a documented default.
 * The caller has the coin's `pool` ref in hand and can read `pool.amm` to choose
 * when there is a real V4 collateral to test against. This is the same bug the
 * $CB link was just fixed for; it is only unfixed here because it is unprovable
 * here.
 */
export const collateralBuyUrl = (token: string) => swapUrl(token);

// There is no separate borrow app: the borrow screen is the first screen of
// this site. The hero's "Borrow $CB" scrolls to it rather than linking off to
// app.cykablyat.vip, which this project does not serve.

/** Whether a link is a real destination or the `"#"` placeholder. */
export const isLive = (url: string) => url !== "#" && url.length > 0;

/**
 * Anchor attributes for a link that leaves the site.
 *
 * A new tab, because the borrow screen is a form somebody may be part-way
 * through and navigating away loses it. `noopener` because the opened page gets
 * a handle on `window.opener` without it, and `noreferrer` to match the
 * site-wide referrer policy in `layout.tsx` — Uniswap does not need to know which
 * of our screens sent the visitor.
 *
 * Returns nothing for a placeholder, so a `"#"` link stays in-tab and its click
 * handler can say "soon" instead of opening an empty window.
 */
export const externalLinkProps = (url: string) =>
  isLive(url) ? ({ target: "_blank", rel: "noreferrer noopener" } as const) : {};

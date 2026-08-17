"use client";

import { useState } from "react";
import { addressUrl, tokenUrl, txUrl } from "@/lib/chain";
import { ago, formatAmount, formatEth, parseSocials, shortAddress, type Launch } from "@/lib/pump";
import s from "./Feed.module.css";

/**
 * Every token ever launched through this contract, newest first.
 *
 * Built entirely from `Launched` logs — there is no backend and no index, and
 * there does not need to be: the event carries the creator, the token, the ETH
 * that went in and the tokens that came out, and the log's own transaction hash
 * is where the name, the blurb and the picture are recovered from. See
 * `loadLaunches` for why that last part has to go via the calldata.
 *
 * What is deliberately not on a card is a price. CBPump has no quote, this site
 * reads no V4 pool state, and a made-up market cap on a launchpad is not a
 * cosmetic lie — it is the number people buy on.
 */
export function Feed({
  launches,
  loading,
  error,
}: {
  launches?: Launch[];
  loading: boolean;
  error?: string;
}) {
  if (error) {
    return (
      <div className="card">
        <p className="bad">Could not read the launches from the chain.</p>
        <p className="faint small">{error}</p>
      </div>
    );
  }

  if (loading && !launches) {
    return (
      <div className="card">
        <p className="muted">Reading the chain…</p>
      </div>
    );
  }

  if (!launches || launches.length === 0) {
    return (
      <div className="card">
        <p className="muted">Nothing has been launched here yet. Be first.</p>
      </div>
    );
  }

  return (
    <div className={s.list}>
      {launches.map((l) => (
        <Card key={`${l.positionId}`} launch={l} />
      ))}
    </div>
  );
}

function Card({ launch }: { launch: Launch }) {
  const [broken, setBroken] = useState(false);
  const socials = parseSocials(launch.socials);
  const when = ago(launch.timestamp);
  const decimals = launch.decimals ?? 18;

  return (
    <article className={s.card}>
      <div className={s.art}>
        {launch.imageURI && !broken ? (
          /* A plain <img>: this is a static export with no optimiser, and the
             host is whatever the creator typed, so there is nothing for
             next/image to pre-measure. `no-referrer` keeps that host from
             learning who is looking. */
          // eslint-disable-next-line @next/next/no-img-element
          <img
            className={s.image}
            src={launch.imageURI}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setBroken(true)}
          />
        ) : (
          <span className={s.initial} aria-hidden="true">
            {(launch.symbol ?? "?").slice(0, 2).toUpperCase()}
          </span>
        )}
      </div>

      <div className={s.body}>
        <div className={s.head}>
          <h3 className={s.name}>
            {launch.name ?? "Unnamed"} <span className={s.ticker}>{launch.symbol ?? ""}</span>
          </h3>
          {launch.closed ? (
            <span className={s.badge} title="The creator has unwound their position">
              closed
            </span>
          ) : launch.leverageBps ? (
            <span className={`${s.badge} ${s.live}`}>{(Number(launch.leverageBps) / 10_000).toFixed(2)}x</span>
          ) : null}
        </div>

        {launch.description && <p className={s.desc}>{launch.description}</p>}

        <dl className={s.stats}>
          <div>
            <dt>First buy</dt>
            <dd className="num">{formatEth(launch.ethSpentOnFirstBuy)} ETH</dd>
          </div>
          <div>
            <dt>Bought</dt>
            <dd className="num">
              {formatAmount(launch.firstBuy, decimals, 0)} {launch.symbol ?? ""}
            </dd>
          </div>
          <div>
            <dt>Creator</dt>
            <dd>
              <a href={addressUrl(launch.creator)} target="_blank" rel="noreferrer noopener">
                {shortAddress(launch.creator)}
              </a>
            </dd>
          </div>
        </dl>

        <div className={s.links}>
          <a href={tokenUrl(launch.token)} target="_blank" rel="noreferrer noopener">
            Token
          </a>
          <a href={txUrl(launch.txHash)} target="_blank" rel="noreferrer noopener">
            Launch tx
          </a>
          {socials.x && (
            <a href={socials.x} target="_blank" rel="noreferrer noopener">
              X
            </a>
          )}
          {socials.telegram && (
            <a href={socials.telegram} target="_blank" rel="noreferrer noopener">
              Telegram
            </a>
          )}
          {when && <span className={s.when}>{when}</span>}
        </div>
      </div>
    </article>
  );
}

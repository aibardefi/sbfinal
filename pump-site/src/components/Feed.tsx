"use client";

import { useState } from "react";
import { tokenUrl } from "@/lib/chain";
import { ago, formatEth, parseSocials, type Launch } from "@/lib/pump";
import s from "./Feed.module.css";

/**
 * Every token ever launched through this contract, newest first.
 *
 * Built entirely from `Launched` logs — no backend, no index, and none needed:
 * the event carries the creator, the token and both sides of the first buy, and
 * the log's own transaction hash is where the name, the blurb and the picture
 * are recovered from. See `loadLaunches` for why that last part has to go via
 * the calldata.
 *
 * What a card deliberately does not show is a market cap or a price move. The
 * launchpads this is modelled on put both on every tile; CBPump has no quote at
 * any layer and this site reads no pool state, so those numbers would be
 * invented — and on a launchpad an invented market cap is not decoration, it is
 * the number people buy on. The three that are real: what the creator put in,
 * what they levered it to, and how long ago.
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
      <div className={s.grid} aria-busy="true">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className={`${s.card} ${s.skeleton}`} />
        ))}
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
    <div className={s.grid}>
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
  const handle = socials.x?.replace(/^https:\/\/x\.com\//, "@").replace(/\/$/, "");

  return (
    <article className={s.card}>
      {/* The tile itself is the link. The X badge is a sibling rather than a
          child so it can be its own link — an anchor inside an anchor is not
          markup a browser will honour. */}
      <a
        className={s.hit}
        href={tokenUrl(launch.token)}
        target="_blank"
        rel="noreferrer noopener"
        aria-label={`${launch.name ?? "Unnamed"} on the explorer`}
      >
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
              {(launch.symbol ?? "?").slice(0, 3).toUpperCase()}
            </span>
          )}

          {when && <span className={s.age}>{when}</span>}
          {launch.closed && <span className={s.closed}>closed</span>}
          {/* The multiple sits on the art rather than in the line below it:
              three numbers on one line is what squeezed the ticker down to a
              letter and a full stop on a 390px phone. */}
          {launch.leverageBps ? (
            <span className={s.lev}>{(Number(launch.leverageBps) / 10_000).toFixed(1)}x</span>
          ) : null}
        </div>

        <div className={s.body}>
          <h3 className={s.name}>{launch.name ?? "Unnamed"}</h3>
          <div className={s.line}>
            <span className={s.ticker}>{launch.symbol ?? "—"}</span>
            <span className={`${s.buy} num`}>{formatEth(launch.ethSpentOnFirstBuy, 4)} ETH</span>
          </div>
        </div>
      </a>

      {handle && (
        <a className={s.handle} href={socials.x} target="_blank" rel="noreferrer noopener">
          {handle}
        </a>
      )}
    </article>
  );
}

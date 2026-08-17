"use client";

import { useState } from "react";
import { Feed } from "@/components/Feed";
import { LaunchModal } from "@/components/LaunchModal";
import { useLaunches } from "@/lib/pump";
import s from "./page.module.css";

/**
 * The launches, and the button that adds one.
 *
 * There is deliberately no sort control. Ordering by anything but age would
 * mean ranking on price, volume or holders, and this contract answers none of
 * those — a "trending" tab here would be a number the site made up. Newest
 * first is the one order the chain actually supports.
 */
export default function Home() {
  const [open, setOpen] = useState(false);
  const launches = useLaunches();

  return (
    <main className="page">
      <section className={s.hero}>
        <div>
          <h1 className={s.headline}>Launch a meme with the pool behind you.</h1>
          <p className={s.sub}>
            Your ETH makes the first buy. The pool&apos;s ETH buys more of it alongside you, up to 30x, in the
            same transaction.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setOpen(true)}>
          Launch a token
        </button>
      </section>

      <div className={s.sectionHead}>
        <h2 className={s.sectionTitle}>All launches</h2>
        <span className="faint small">newest first</span>
      </div>

      <Feed launches={launches.data} loading={launches.loading} error={launches.error} />

      <LaunchModal open={open} onClose={() => setOpen(false)} onLaunched={() => void launches.refresh()} />
    </main>
  );
}

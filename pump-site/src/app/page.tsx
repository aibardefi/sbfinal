"use client";

import { useState } from "react";
import { BoostPanel } from "@/components/BoostPanel";
import { Feed } from "@/components/Feed";
import { Header } from "@/components/Header";
import { PoolPanel } from "@/components/PoolPanel";
import { PositionsPanel } from "@/components/PositionsPanel";
import { DEPLOYMENT, addressUrl } from "@/lib/chain";
import { shortAddress, useLaunches } from "@/lib/pump";
import s from "./page.module.css";

const TABS = ["Launch", "Feed", "Positions", "Pool"] as const;
type Tab = (typeof TABS)[number];

/**
 * One page, four panels.
 *
 * The feed's data is loaded here rather than inside the tab, so that launching
 * something can refresh it and so that switching tabs does not re-scan five
 * months of logs each time.
 */
export default function Home() {
  const [tab, setTab] = useState<Tab>("Launch");
  const launches = useLaunches();

  return (
    <>
      <Header />

      <main className="page">
        <nav className={s.tabs} aria-label="Sections">
          {TABS.map((t) => (
            <button
              key={t}
              type="button"
              className={s.tab}
              aria-current={t === tab ? "page" : undefined}
              onClick={() => setTab(t)}
            >
              {t}
            </button>
          ))}
        </nav>

        {tab === "Launch" && (
          <BoostPanel
            onLaunched={() => {
              void launches.refresh();
              setTab("Feed");
            }}
          />
        )}
        {tab === "Feed" && (
          <Feed launches={launches.data} loading={launches.loading} error={launches.error} />
        )}
        {tab === "Positions" && <PositionsPanel />}
        {tab === "Pool" && <PoolPanel />}

        <footer className={s.footer}>
          <p>
            CBPump on Robinhood Chain (4663) —{" "}
            <a href={addressUrl(DEPLOYMENT.pump)} target="_blank" rel="noreferrer noopener">
              {shortAddress(DEPLOYMENT.pump)}
            </a>
            . This site reads and signs against that contract and nothing else.
          </p>
          <p className="faint">
            No oracle, no liquidation, no deadline. The pool bears the loss when a bag closes for less than its
            debt.
          </p>
        </footer>
      </main>
    </>
  );
}

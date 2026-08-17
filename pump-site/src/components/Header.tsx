"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { shortAddress } from "@/lib/pump";
import { useWallet } from "@/lib/wallet";
import { ConnectPanel } from "./ConnectPanel";
import s from "./Header.module.css";

const LINKS = [
  { href: "/", label: "Launches" },
  { href: "/positions", label: "Positions" },
  { href: "/pool", label: "Pool" },
] as const;

/**
 * The one piece of chrome: where you are, who you are, and which chain.
 *
 * The network chip is not decoration. Every write here is on chain 4663 and the
 * launcher CBPump calls exists nowhere else, so a wallet pointed at another
 * network gets one button that fixes it rather than a revert it has paid for.
 */
export function Header() {
  const wallet = useWallet();
  const path = usePathname();

  return (
    <header className={s.bar}>
      <Link href="/" className={s.brand}>
        <Capy />
        <span className={s.name}>capyboost</span>
      </Link>

      <nav className={s.nav} aria-label="Sections">
        {LINKS.map((l) => (
          <Link
            key={l.href}
            href={l.href}
            className={s.link}
            aria-current={path === l.href ? "page" : undefined}
          >
            {l.label}
          </Link>
        ))}
      </nav>

      <div className={s.right}>
        {wallet.wrongNetwork && (
          <button type="button" className="btn btn-small" onClick={() => void wallet.switchNetwork()}>
            Switch network
          </button>
        )}

        {wallet.account ? (
          <button
            type="button"
            className={`btn btn-small ${s.account}`}
            onClick={wallet.disconnect}
            title="Disconnect"
          >
            {shortAddress(wallet.account)}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-small"
            disabled={!wallet.ready || wallet.connecting}
            onClick={wallet.connect}
          >
            {wallet.connecting ? "Connecting…" : "Connect"}
          </button>
        )}
      </div>

      <ConnectPanel theme="dark" open={wallet.panelOpen} onClose={wallet.closeConnect} />
    </header>
  );
}

/** Inline, because `img-src` should not have to allow a host for a logo. */
function Capy() {
  return (
    <svg width="24" height="24" viewBox="0 0 32 32" aria-hidden="true">
      <rect x="3" y="9" width="26" height="17" rx="8" fill="#a9754a" />
      <rect x="20" y="6" width="9" height="9" rx="4.5" fill="#c08a5b" />
      <circle cx="24" cy="10.5" r="1.2" fill="#141414" />
      <rect x="26.5" y="9.5" width="3.5" height="2.4" rx="1.2" fill="#8a5c36" />
      <path d="M6 20h12" stroke="#8a5c36" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

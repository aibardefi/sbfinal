import { DEPLOYMENT, addressUrl, shortAddress } from "@/lib/chain";
import s from "./Footer.module.css";

/**
 * Which contract this is, on every page.
 *
 * Not a formality: the proxy address is the whole trust statement of the site,
 * and the second line is the one thing a visitor should know before putting ETH
 * anywhere near it. Both stay small and neither is behind a link that has to be
 * pressed.
 */
export function Footer() {
  return (
    <footer className={s.foot}>
      <div className="page">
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
      </div>
    </footer>
  );
}

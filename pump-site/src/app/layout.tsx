import type { Metadata, Viewport } from "next";
import { Footer } from "@/components/Footer";
import { Header } from "@/components/Header";
import { Providers } from "@/components/Providers";
import { RPC_ORIGIN } from "@/lib/rpc";
import "./globals.css";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://capyboost.vip";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: "Capyboost — launch a meme with the pool behind you",
  description:
    "Launch a token on Robinhood Chain and lever the first buy with the pool's ETH, in one transaction. Close whenever: the pool is repaid first, the rest of the bag is yours.",
  openGraph: {
    title: "Capyboost",
    description: "Launch a meme with the pool behind you.",
    url: SITE_URL,
    type: "website",
  },
};

/**
 * The policy.
 *
 * Same shape as the lending site's, with one deliberate difference: `img-src`
 * allows any `https:` host. A launch's picture is a URL the creator types in, it
 * is stored in the launcher's token data and nowhere else, and there is no
 * allowlist that could be right — so either the feed shows creator-supplied
 * images from anywhere, or it shows none. Everything a remote image can do here
 * is be a picture or 404; scripts, styles, fonts, frames and XHR stay locked to
 * this origin plus the two named services below.
 *
 * `frame-ancestors` is deliberately absent — browsers ignore it in a meta tag.
 * It has to be a real response header, which is what `public/_headers` is for.
 */
const WALLETCONNECT_CONNECT_SRC =
  "wss://*.walletconnect.org wss://*.walletconnect.com " +
  "https://*.walletconnect.org https://*.walletconnect.com https://*.web3modal.org";

const WALLETCONNECT_FRAME_SRC = "https://*.walletconnect.org https://*.walletconnect.com";

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  // Reown's picker styles itself with Inter from Google Fonts; without the
  // stylesheet host it renders as blank grey tiles.
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  // See the note above: meme art is creator-supplied and comes from anywhere.
  // `blob:` is what AppKit's wallet logos actually render as — it fetches the
  // bytes through connect-src and hands the element an object URL.
  "img-src 'self' data: blob: https:",
  "font-src 'self' https://fonts.gstatic.com",
  // One RPC origin, named. Never a wildcard, never a widened default-src.
  `connect-src 'self' ${RPC_ORIGIN} ${WALLETCONNECT_CONNECT_SRC}`,
  `frame-src 'self' ${WALLETCONNECT_FRAME_SRC}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join("; ");

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#0e0b08",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <head>
        <meta httpEquiv="Content-Security-Policy" content={CSP} />
        {/* Nothing outbound needs to know which page sent the visitor, and the
            feed links to creator-supplied hosts. */}
        <meta name="referrer" content="no-referrer" />
      </head>
      <body>
        {/* Header and footer live here rather than in each page: the pages are
            three separate documents in a static export, and a chrome copied
            into each is a chrome that drifts. */}
        <Providers>
          <Header />
          {children}
          <Footer />
        </Providers>
      </body>
    </html>
  );
}

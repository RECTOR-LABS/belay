import type { Metadata } from "next";
import { connection } from "next/server";
import { JetBrains_Mono, Space_Grotesk } from "next/font/google";
import { GUARDIAN_PROGRAM_STATUS, StatusLine, TopBar } from "@/components/fe/status-line";
import { SiteNav } from "@/components/fe/site-nav";
import { SiteFooter } from "@/components/fe/site-footer";
import "@/app/globals.css";

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jetbrains-mono",
});

const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  variable: "--font-space-grotesk",
});

export const metadata: Metadata = {
  title: "belay",
  description: "On-chain rope for delegated perps trading",
};

// The whole backend plane targets the mainnet fork (G-7, SPEC-BE §8).
const network = "mainnet-fork" as const;

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  // The §13 nonce plumbing needs dynamically rendered pages: Next applies
  // the proxy's nonce during server-side rendering, and a statically
  // prerendered page has no request to read it from (the current Next CSP
  // guide). One connection() at the root opts the whole route tree into
  // per-request rendering — this app is a live instrument that fetches per
  // request anyway (SPEC-FE §10).
  await connection();
  return (
    <html lang="en" className="dark">
      <body
        className={`${jetbrainsMono.variable} ${spaceGrotesk.variable} min-h-screen antialiased`}
      >
        {/* §9: skip-to-main from the shell — the first tab stop on every
            route; #main takes focus via tabindex="-1". */}
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded-control focus:bg-background focus:px-2 focus:py-1 focus:text-sm focus:underline"
        >
          Skip to main content
        </a>
        <TopBar>
          <StatusLine network={network} programStatus={GUARDIAN_PROGRAM_STATUS} />
        </TopBar>
        <SiteNav />
        <main id="main" tabIndex={-1}>{children}</main>
        <SiteFooter />
      </body>
    </html>
  );
}

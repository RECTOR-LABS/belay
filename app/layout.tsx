import type { Metadata } from "next";
import { JetBrains_Mono, Space_Grotesk } from "next/font/google";
import { StatusLine, TopBar } from "@/components/fe/status-line";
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

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className="dark">
      <body
        className={`${jetbrainsMono.variable} ${spaceGrotesk.variable} min-h-screen antialiased`}
      >
        <TopBar>
          <StatusLine network={network} />
        </TopBar>
        <main>{children}</main>
      </body>
    </html>
  );
}

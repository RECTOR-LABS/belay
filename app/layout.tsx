import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "belay",
  description: "On-chain rope for delegated perps trading",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

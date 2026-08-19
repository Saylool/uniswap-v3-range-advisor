import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "LP Range Advisor",
  description: "Read-only Uniswap v3 historical range analysis",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>): React.ReactNode {
  return (
    <html lang="tr">
      <body>{children}</body>
    </html>
  );
}

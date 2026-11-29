import type { Metadata } from "next";
// Fonts ship with the app (npm), so builds and the demo never depend on Google Fonts being reachable.
// Each package includes the latin-ext subset as well.
import "@fontsource/instrument-serif/400.css";
import "@fontsource/instrument-serif/400-italic.css";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./globals.css";
import { Providers } from "./providers";

export const metadata: Metadata = {
  title: "AgentVault · Cloud budgets for AI agents",
  description: "On-chain budgets on Solana for AI agents that spend on cloud: hard limits, and human approval signed by your wallet.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}

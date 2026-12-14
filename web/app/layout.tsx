import type { Metadata } from "next";
import { Inter } from "next/font/google";
import { Suspense } from "react";
import { Wall } from "@/components/wall";
import "./globals.css";
import { cn } from "@/lib/utils";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter" });

const title = "Caltab: buy and sell on Solana from the tools you already use";
const description = "Buy and sell coins on Solana from a spreadsheet, a calendar event or a Notion row, priced by CoinGecko in your own currency. Signed in your own wallet. Devnet.";

export const metadata: Metadata = {
  title,
  description,
  openGraph: { title, description, siteName: "Caltab", type: "website" },
  twitter: { card: "summary", title, description },
  icons: { icon: "/caltab-icon.svg" },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" data-scroll-behavior="smooth" className={cn("h-full antialiased font-sans", inter.variable)}>
      <body className="min-h-full flex flex-col font-sans">
        <Suspense>
          <Wall />
        </Suspense>
        {children}
      </body>
    </html>
  );
}

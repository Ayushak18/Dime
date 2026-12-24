import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Markets · Dime",
  description:
    "Track simulated stock prices and follow your personal watchlist.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

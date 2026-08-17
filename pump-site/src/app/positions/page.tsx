import type { Metadata } from "next";
import { PositionsPanel } from "@/components/PositionsPanel";

export const metadata: Metadata = { title: "Your positions — Capyboost" };

export default function PositionsPage() {
  return (
    <main className="page">
      <h1 className="pageTitle">Your positions</h1>
      <PositionsPanel />
    </main>
  );
}

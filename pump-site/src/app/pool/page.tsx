import type { Metadata } from "next";
import { PoolPanel } from "@/components/PoolPanel";

export const metadata: Metadata = { title: "The pool — Capyboost" };

export default function PoolPage() {
  return (
    <main className="page">
      <h1 className="pageTitle">The pool</h1>
      <PoolPanel />
    </main>
  );
}

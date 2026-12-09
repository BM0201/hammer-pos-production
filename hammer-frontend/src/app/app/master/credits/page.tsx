"use client";

import { MasterCreditOverview } from "@/components/credit/credit-panels";

export default function MasterCreditsPage() {
  return (
    <section className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="h-8 w-1 rounded-full" style={{ background: "linear-gradient(to bottom, var(--color-master-400), var(--color-master-600))" }} />
        <div>
          <h1 className="text-xl font-bold tracking-tight text-[var(--color-text)]">Créditos y entregas</h1>
          <p className="text-sm text-[var(--color-text-muted)]">Lo que deben los clientes, lo que falta entregar y el límite de cada cliente.</p>
        </div>
      </div>
      <MasterCreditOverview />
    </section>
  );
}

"use client";

import { Suspense } from "react";
import { TrucksHub } from "@/components/trucks/trucks-hub";

export default function MasterTrucksPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-[var(--color-text-muted)]">Cargando camiones…</div>}>
      <TrucksHub />
    </Suspense>
  );
}

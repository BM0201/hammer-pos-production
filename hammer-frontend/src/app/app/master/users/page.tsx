"use client";

import { Suspense } from "react";
import { HrHub } from "@/components/payroll/hr-hub";

export default function MasterUsersPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-[var(--color-text-muted)]">Cargando RRHH…</div>}>
      <HrHub />
    </Suspense>
  );
}

"use client";

import type { ReactNode } from "react";
import { AlertTriangle, Loader2, RefreshCw } from "lucide-react";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { Button } from "@/components/ui/button";

export type Branch = { id: string; code: string; name: string };

export function getErr(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export async function requestJson<T>(url: string, fallback: string, init?: { method: string; body?: unknown }): Promise<T> {
  const res = await apiFetch(url, init && {
    method: init.method,
    ...(init.body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(init.body) }),
  });
  const raw = await res.json().catch(() => null);
  if (!res.ok) throw new Error(raw?.error?.message ?? raw?.message ?? fallback);
  return unwrapApiData<T>(raw);
}

export function LoadingBlock({ label }: { label: string }) {
  return (
    <div role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-[var(--color-text-muted)]">
      <Loader2 className="h-5 w-5 animate-spin text-[var(--color-master-500)]" aria-hidden /> {label}
    </div>
  );
}

export function ErrorBlock({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--color-danger-200)] bg-[var(--color-danger-50)] p-4 text-sm text-[var(--color-danger-700)]">
      <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">{message}</span>
      <Button variant="secondary" className="min-h-11" icon={<RefreshCw className="h-4 w-4" aria-hidden />} onClick={onRetry}>Reintentar</Button>
    </div>
  );
}

export function Card({ header, children }: { header: ReactNode; children: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)]">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--color-border)] bg-[var(--color-surface-muted)] px-4 py-2">{header}</div>
      {children}
    </section>
  );
}

export function QtyInput({ value, onChange, label, invalid = false, disabled = false }: { value: string; onChange: (value: string) => void; label: string; invalid?: boolean; disabled?: boolean }) {
  return (
    <div className="w-24 shrink-0">
      <input
        type="number"
        inputMode="decimal"
        min="0"
        step="any"
        value={value}
        disabled={disabled}
        aria-label={label}
        aria-invalid={invalid || undefined}
        onFocus={(e) => e.target.select()}
        onChange={(e) => onChange(e.target.value)}
        className={`hm-input h-11 text-right font-semibold tabular-nums ${invalid ? "border-[var(--color-danger-500)]" : ""}`}
      />
    </div>
  );
}
